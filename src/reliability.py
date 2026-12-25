"""Rolling technical failures, independent of rated results."""

import io
import json
import logging
from pathlib import Path
from threading import Lock
from time import monotonic

import chess.pgn

from src.gcp import get_gcs_bucket
from src.prompts import RetryReason

WINDOW = 50
MIN_GAMES = 10
FAILURES = {
    RetryReason.EMPTY_RESPONSE.value,
    RetryReason.INVALID_JSON.value,
    RetryReason.INVALID_UCI_FORMAT.value,
    # Original PGN labels.
    "empty response",
    "invalid response",
    "invalid move format",
}
SNAPSHOT = Path(__file__).with_name("reliability.json")


def record(history, headers):
    """Append one flag per participant, oldest first. Only the failing side gets 1."""
    result = headers.get("Result")
    reason = headers.get("Termination", "")
    if result not in ("1-0", "0-1", "1/2-1/2") or reason.startswith("Authentication failed"):
        return
    for side, loss in (("White", "0-1"), ("Black", "1-0")):
        player = headers[side]
        failed = reason in FAILURES and result == loss
        history[player] = (history.get(player, "") + ("1" if failed else "0"))[-WINDOW:]


def summarize(flags):
    games = len(flags)
    if not games:
        return None
    errors = flags.count("1")
    rate = 100 * errors / games
    return {
        "errors": errors,
        "games": games,
        "rate": round(rate, 1),
        "small": games < MIN_GAMES,
        "warning": rate > 20,
    }


def read_pgn_headers(blob):
    headers = blob.metadata or {}
    if "Termination" in headers:
        return headers
    # Archives written before metadata was added.
    text = blob.download_as_bytes(end=1023).decode("utf-8", errors="replace")
    return chess.pgn.read_headers(io.StringIO(text))


def update(snapshot, bucket):
    """Read canonical PGNs only. The shareable JSON copies would double-count games."""
    history = snapshot["history"].copy()
    through = snapshot["through"]
    # GCS returns timestamped names in chronological order, start_offset inclusive.
    for blob in bucket.list_blobs(
        prefix="games/", start_offset=through, end_offset="games/:",
        match_glob="games/*.pgn", fields="items(name,metadata),nextPageToken",
    ):
        if blob.name <= through:
            continue
        headers = read_pgn_headers(blob)
        if headers:
            record(history, headers)
        through = blob.name
    return {"through": through, "history": history}


_current = json.loads(SNAPSHOT.read_text())
_refresh_at = 0
_lock = Lock()


def error_rates():
    """Keep the last good data if storage is unavailable or a refresh is running."""
    global _current, _refresh_at
    if monotonic() >= _refresh_at and _lock.acquire(blocking=False):
        try:
            if monotonic() >= _refresh_at:
                _refresh_at = monotonic() + 60
                bucket = get_gcs_bucket()
                if bucket:
                    _current = update(_current, bucket)
        except Exception:
            logging.exception("Could not refresh model error rates")
        finally:
            _lock.release()
    return {model: summarize(flags) for model, flags in _current["history"].items()}


if __name__ == "__main__":
    # Refresh the bundled snapshot locally with python -m src.reliability.
    snapshot = update(_current, get_gcs_bucket())
    SNAPSHOT.write_text(json.dumps(snapshot, indent=2, sort_keys=True) + "\n")

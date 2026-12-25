"""Index finished games and load archived replays."""

import io
import logging
import re
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from functools import lru_cache
from threading import Lock
from time import monotonic

import chess.pgn

from src.gcp import get_gcs_bucket, read_json_from_gcs
from src.prompts import RetryReason
from src.reliability import read_pgn_headers

PAGE_SIZE = 20
GAME_ID = re.compile(r"(\d{19})_([^/]+)_vs_([^/]+)")
_readers = ThreadPoolExecutor(max_workers=6)
REASONS = {
    RetryReason.EMPTY_RESPONSE.value: "No response",
    "empty response": "No response",
    RetryReason.ILLEGAL_MOVE.value: "Illegal moves",
    RetryReason.INVALID_JSON.value: "Invalid response",
    RetryReason.INVALID_UCI_FORMAT.value: "Invalid format",
    "threefold repetition": "Repetition",
    "exceeded moves limit": "Move limit",
}


def list_games(bucket, models):
    """Pair PGN and JSON by timestamped ID, ignoring separate share links."""
    ids = {m["id"].replace("/", "-"): m["id"] for m in models}
    games = {}
    for blob in bucket.list_blobs(
        prefix="games/", start_offset="games/0", end_offset="games/:",
        fields="items(name,metadata),nextPageToken",
    ):
        game_id, _, ext = blob.name.removeprefix("games/").rpartition(".")
        match = GAME_ID.fullmatch(game_id)
        if not match or ext not in ("pgn", "json"):
            continue
        if game_id not in games:
            timestamp, white, black = match.groups()
            games[game_id] = {
                "id": game_id,
                "date": datetime.fromtimestamp(int(timestamp) // 10**9, timezone.utc),
                "white": ids.get(white, white.replace("-", "/", 1)),
                "black": ids.get(black, black.replace("-", "/", 1)),
            }
        if ext == "pgn" and blob.metadata:
            games[game_id]["headers"] = blob.metadata
    return [games[key] for key in sorted(games, reverse=True)]


def load_replay(game_id):
    data = read_json_from_gcs(f"games/{game_id}.json")
    if data.get("fen") or not GAME_ID.fullmatch(game_id):
        return data

    # Early archives can lack the final position, or have only the PGN.
    try:
        text = get_gcs_bucket().blob(f"games/{game_id}.pgn").download_as_text()
        game = chess.pgn.read_game(io.StringIO(text))
        if not game:
            return data
        if data:
            return dict(data, fen=game.end().board().fen())
        board = game.board()
        moves = []
        for move in game.mainline_moves():
            moves.append({
                "color": "White" if board.turn else "Black",
                "move_number": board.fullmove_number,
                "fen_before": board.fen(),
                "move": move.uci(),
            })
            board.push(move)
        return {
            "white_player": game.headers["White"], "black_player": game.headers["Black"],
            "result": game.headers["Result"], "termination": game.headers.get("Termination"),
            "moves": moves, "fen": board.fen(),
        }
    except Exception:
        logging.warning("Could not read PGN for %s", game_id)
        return data


class GameArchive:
    def __init__(self):
        self.lock = Lock()
        self.refresh_at = 0
        self.index = None

    def _index(self, models):
        with self.lock:
            if monotonic() >= self.refresh_at:
                try:
                    bucket = get_gcs_bucket()
                    self.index = list_games(bucket, models)
                    self.bucket = bucket
                except Exception:
                    logging.exception("Could not refresh game archive")
                self.refresh_at = monotonic() + 60
            return self.index

    @lru_cache(maxsize=2048)
    def _old_headers(self, game_id):
        return read_pgn_headers(self.bucket.blob(f"games/{game_id}.pgn")) or {}

    def page(self, models, model, number):
        games = self._index(models)
        if games is None:
            return None
        players = {g[side] for g in games for side in ("white", "black")}
        if model:
            games = [g for g in games if model in (g["white"], g["black"])]
        pages = max(1, (len(games) + PAGE_SIZE - 1) // PAGE_SIZE)
        number = min(max(number, 1), pages)
        start = (number - 1) * PAGE_SIZE

        def summarize(game):
            headers = game.get("headers")
            if not headers:
                # Only read the first KB of older PGNs on the requested page.
                try:
                    headers = self._old_headers(game["id"])
                except Exception:
                    logging.warning("Missing game headers for %s", game["id"])
                    headers = {}
            reason = headers.get("Termination", "")
            result = headers.get("Result", "")
            if reason.startswith("Authentication failed"):
                result, reason = "Canceled", "API key error"
            elif reason in (RetryReason.EMPTY_RESPONSE.value, "empty response"):
                result = "Canceled"
            return dict(game, result=result, reason=REASONS.get(reason, reason.capitalize()))

        return {
            "games": list(_readers.map(summarize, games[start:start + PAGE_SIZE])),
            "players": players, "count": len(games), "number": number, "pages": pages,
        }

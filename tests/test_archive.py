import unittest
from unittest.mock import Mock, patch

from src.archive import GameArchive, load_replay


MODELS = [{"id": name} for name in ("x-ai/grok-4", "x-ai/grok-4.3", "openai/gpt-6-luna")]


def files(second, white, black, reason="checkmate"):
    name = f"games/{1700000000000000000 + second * 10**9}_{white}_vs_{black}"
    replay, pgn = Mock(), Mock()
    replay.name, pgn.name = name + ".json", name + ".pgn"
    pgn.metadata = {"Result": "1-0", "Termination": reason} if reason else None
    return [replay, pgn]


class ArchiveTests(unittest.TestCase):
    def setUp(self):
        storage = patch("src.archive.get_gcs_bucket")
        self.bucket = storage.start().return_value
        self.addCleanup(storage.stop)
        self.archive = GameArchive()

    @patch("src.archive.PAGE_SIZE", 1)
    def test_exact_filter_on_either_color_before_paging(self):
        self.bucket.list_blobs.return_value = (
            files(1, "x-ai-grok-4", "openai-gpt-6-luna")
            + files(2, "openai-gpt-6-luna", "x-ai-grok-4", "No response from the model.")
            + files(3, "openai-gpt-6-luna", "x-ai-grok-4.3")
        )
        recent = self.archive.page(MODELS, "x-ai/grok-4", 1)
        older = self.archive.page(MODELS, "x-ai/grok-4", 2)
        self.assertEqual((recent["count"], recent["pages"]), (2, 2))
        self.assertEqual(recent["games"][0]["black"], "x-ai/grok-4")
        self.assertEqual(recent["games"][0]["result"], "Canceled")
        self.assertEqual(older["games"][0]["white"], "x-ai/grok-4")
        self.assertEqual(older["games"][0]["result"], "1-0")
        self.bucket.list_blobs.assert_called_once()
        self.bucket.blob.assert_not_called()

    def test_older_headers_and_no_duplicate_games(self):
        replay, pgn = files(1, "openai-gpt-6-luna", "old-model", reason=None)
        shared = Mock()
        shared.name = "games/gpt-6-luna-vs-old-model-12345678.json"
        self.bucket.list_blobs.return_value = [
            replay, pgn, shared,
        ]
        self.bucket.blob.return_value.metadata = None
        self.bucket.blob.return_value.download_as_bytes.return_value = (
            b'[Result "1/2-1/2"]\n[Termination "stalemate"]\n'
        )
        page = self.archive.page(MODELS, "", 1)
        self.assertEqual(page["count"], 1)
        self.assertEqual(page["games"][0]["id"], replay.name[6:-5])
        self.assertEqual(page["games"][0]["result"], "1/2-1/2")
        self.assertEqual(page["games"], self.archive.page(MODELS, "old/model", 1)["games"])
        self.bucket.blob.assert_called_once_with(pgn.name)

    @patch("src.archive.read_json_from_gcs", return_value={})
    def test_pgn_only_replay(self, read_json):
        pgn = files(1, "x-ai-grok-4", "openai-gpt-6-luna")[1]
        self.bucket.list_blobs.return_value = [pgn]
        self.bucket.blob.return_value.download_as_text.return_value = (
            '[White "x-ai/grok-4"]\n[Black "openai/gpt-6-luna"]\n'
            '[Result "0-1"]\n[Termination "checkmate"]\n\n1. f3 e5 2. g4 Qh4# 0-1'
        )
        game = self.archive.page(MODELS, "", 1)["games"][0]
        replay = load_replay(game["id"])
        self.assertEqual(len(replay["moves"]), 4)
        self.assertEqual(replay["moves"][-1]["move"], "d8h4")
        self.assertEqual(replay["result"], "0-1")
        read_json.return_value = {"fen": replay["fen"], "moves": []}
        self.assertEqual(load_replay(game["id"]), read_json.return_value)
        self.bucket.blob.return_value.download_as_text.assert_called_once()

import unittest
from pathlib import Path
from unittest.mock import Mock

from jinja2 import Template

from src.prompts import RetryReason
from src.reliability import record, summarize, update


def headers(reason, result="1-0"):
    return {"White": "a", "Black": "b", "Result": result, "Termination": reason}


class ModelReliabilityTests(unittest.TestCase):
    def test_only_the_disqualified_model_gets_an_error(self):
        history = {}
        record(history, headers(RetryReason.EMPTY_RESPONSE.value))
        record(history, headers(RetryReason.INVALID_JSON.value, "0-1"))
        record(history, headers(RetryReason.INVALID_UCI_FORMAT.value))
        record(history, headers("empty response", "0-1"))
        self.assertEqual(history, {"a": "0101", "b": "1010"})

    def test_sporting_results_count_and_authentication_does_not(self):
        history = {}
        for reason in (RetryReason.ILLEGAL_MOVE.value, "Resigned", "checkmate"):
            record(history, headers(reason))
        record(history, headers("stalemate", "1/2-1/2"))
        record(history, headers(RetryReason.AUTHENTICATION_FAILED.value))
        record(history, headers("unfinished", "*"))
        self.assertEqual(history, {"a": "0000", "b": "0000"})

    def test_windows_are_per_player(self):
        history = {"a": "1" + "0" * 49, "b": "1"}
        record(history, headers("invalid response"))
        self.assertEqual(history, {"a": "0" * 50, "b": "11"})

    def test_sample_and_warning_thresholds(self):
        self.assertIsNone(summarize(""))
        self.assertTrue(summarize("1" * 9)["small"])
        self.assertTrue(summarize("1" * 9)["warning"])
        self.assertFalse(summarize("1" + "0" * 19)["warning"])  # 5%
        self.assertFalse(summarize("11" + "0" * 8)["warning"])  # 20%
        self.assertTrue(summarize("11" + "0" * 7)["warning"])

    def test_incremental_refresh_and_old_pgn_fallback(self):
        bucket, first, second = Mock(), Mock(), Mock()
        first.name, first.metadata = "games/1.pgn", None
        first.download_as_bytes.return_value = (
            b'[White "a"]\n[Black "b"]\n[Result "1-0"]\n[Termination "empty response"]\n'
        )
        second.name, second.metadata = "games/2.pgn", headers("checkmate")
        bucket.list_blobs.return_value = [first, second]
        snapshot = update({"through": "", "history": {}}, bucket)
        self.assertEqual(snapshot["history"], {"a": "00", "b": "10"})
        self.assertEqual(update(snapshot, bucket), snapshot)
        second.download_as_bytes.assert_not_called()

    def test_display_thresholds_match_selector_warnings(self):
        template = Path(__file__).parents[1] / "templates" / "reliability.html"
        macros = Template(template.read_text()).module
        for flags, color in [
            ("0", "green"), ("1" + "0" * 20, "green"), ("1" + "0" * 19, "orange"),
            ("10000", "orange"), ("1000", "red"),
        ]:
            with self.subTest(flags=flags):
                stats = summarize(flags)
                self.assertIn(f"text-{color}-", macros.error_rate(stats))
                self.assertEqual("⚠" in macros.warning(stats), color == "red")

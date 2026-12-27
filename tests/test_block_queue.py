"""Offline checks of a round, from the ntfy poll to the published index."""
import io
import json
import os
import tempfile
import unittest
from contextlib import redirect_stdout
from unittest import mock

from builder.scripts import build_blocks as bb


A, B = "10-3147-4216", "20-3147-4217"


class BlockQueueTest(unittest.TestCase):
    def round_trip(self, queue, expected, *, index=None, stream=False, limit=8, issues=None):
        # A second GET would miss the request. No notices or map downloads in this test.
        def build(bid, *args):
            return "b", {"id": bid, "title": "Map", "kb": 2, "date": bb.today()}

        with tempfile.TemporaryDirectory() as repo, mock.patch.dict(os.environ, BLOCK_IDS=""), \
                mock.patch.object(bb, "read_queue", side_effect=[queue]), mock.patch.object(bb, "status"), \
                mock.patch.object(bb, "build_block", side_effect=build), mock.patch.object(bb, "log"), \
                mock.patch.object(bb, "today", return_value="2026-11-10"), mock.patch.object(bb.time, "sleep"):
            if index is not None:
                bb.save_index(repo, index)
            cli = mock.Mock(stdout=json.dumps(issues).encode())
            patch = mock.patch.object(bb.subprocess, "run", return_value=cli)
            gh = patch.start(); self.addCleanup(patch.stop)
            plan = os.path.join(repo, "plan.json")
            pending = os.path.join(repo, "pending.json")
            args = ["--repo", repo, "--plan", plan, "--max-run", str(limit)]
            if issues is not None:
                args.append("--github-issues")
            event = b'{"event":"message","message":"20-3147-4217"}\n'
            with mock.patch.object(bb.urllib.request, "urlopen", return_value=io.BytesIO(event)) as urlopen, \
                    redirect_stdout(io.StringIO()) as out:
                bb.main(args + (["--linger", "1"] if stream else ["--poll"]))
                self.assertEqual(out.getvalue().strip(), expected)
                self.assertEqual(urlopen.call_count, int(stream))
            bb.main(args + ["--pending", pending])
            bb.main(["--repo", repo, "--apply", pending, "--commit", "abc1234def"])
            self.assertEqual(gh.call_count, int(issues is not None))
            if issues is not None:
                self.assertEqual(gh.call_args.args[0][:5], ["gh", "issue", "list", "--repo", "yukij3/micromaps-data"])
                self.assertEqual(gh.call_args.args[0][-2:], ["--json", "title"])
            return bb.load_index(repo)

    def test_selected_and_deferred_ids_survive_a_single_poll(self):
        result = self.round_trip([A, A, "../bad", B], A, limit=1)
        self.assertEqual(list(result["b"]), [A])
        self.assertEqual(list(result["q"]), [B])

    def test_exhausted_day_still_saves_the_queue(self):
        spent = dict(bb.new_index(), n=["2026-11-10", 40])
        result = self.round_trip([A, B], "-", index=spent)
        self.assertEqual(result["b"], {})
        self.assertEqual(set(result["q"]), {A, B})
        self.assertEqual(result["n"], spent["n"])

    def test_stream_id_survives_and_failed_id_waits_for_next_run(self):
        failed = dict(bb.new_index(), n=["2026-11-10", 1], q={A: int(bb.time.time())}, f={A: 1})
        result = self.round_trip([], B, index=failed, stream=True)
        self.assertEqual(list(result["b"]), [B])
        self.assertEqual(result["q"], failed["q"])
        self.assertEqual(result["f"], failed["f"])

    def test_stream_id_is_saved_even_after_budget_runs_out(self):
        spent = dict(bb.new_index(), n=["2026-11-10", 40])
        result = self.round_trip([], "-", index=spent, stream=True)
        self.assertEqual(result["b"], {})
        self.assertEqual(list(result["q"]), [B])

    def test_public_form_title_enters_same_budgeted_queue_once(self):
        bid = "20-3011-2917"
        titles = [bb.ISSUE_PREFIX + x for x in [bid, bid, A, "20-0-0", "20-03011-2917", bid + " extra"]]
        rows = [{"title": t} for t in titles] + [{"title": "Discussion " + bid}, {"body": bid}, None]
        result = self.round_trip([A, A], A, limit=1, issues=rows)
        self.assertEqual(set(result["b"]), {A})
        self.assertEqual(set(result["q"]), {bid})
        result = self.round_trip([], bid, index=result, issues=rows)
        self.assertEqual(set(result["b"]), {A, bid})
        self.assertFalse(result.get("q"))
        self.assertEqual(result["n"][1], 2)

    def test_issues_do_not_bypass_spent_budget(self):
        spent = dict(bb.new_index(), n=["2026-11-10",40])
        result = self.round_trip([], "-", index=spent, issues=[{"title": bb.ISSUE_PREFIX + B}])
        self.assertFalse(result["b"])
        self.assertEqual(set(result["q"]), {B})

    def test_issue_read_failure_is_isolated(self):
        with mock.patch.object(bb.subprocess,"run",side_effect=OSError), mock.patch.object(bb,"log"):
            self.assertEqual(bb.read_issue_queue(), [])

    def test_explicit_only_poll_never_reads_either_submission_source(self):
        with tempfile.TemporaryDirectory() as repo, mock.patch.dict(os.environ, BLOCK_IDS=""), \
                mock.patch.object(bb, "read_queue") as ntfy, mock.patch.object(bb, "read_issue_queue") as gh, \
                redirect_stdout(io.StringIO()) as output:
            bb.main(["--repo", repo, "--poll", "--github-issues", "--no-queue", A])
        self.assertEqual(output.getvalue().strip(), A)
        ntfy.assert_not_called()
        gh.assert_not_called()

    def test_recent_issue_batch_is_processed_in_fifo_order(self):
        rows = [{"title": bb.ISSUE_PREFIX + B}, {"title": bb.ISSUE_PREFIX + A}]
        with mock.patch.object(bb.subprocess, "run", return_value=mock.Mock(stdout=json.dumps(rows))) as gh:
            self.assertEqual(bb.read_issue_queue(), [A, B])
        self.assertIn("sort:created-desc", gh.call_args.args[0][8])

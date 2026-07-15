#!/usr/bin/env python3
# Custom grader for the wtq-* suites: per-question answer matching with the OFFICIAL
# WikiTableQuestions evaluator semantics (evaluator.py v1.0.2, ported Python 2 → 3).
# Copied into each suite dir as run-eval.py by skill-building/build-suites.py.
#
# Suite runner contract. Invoked as:
#   run-eval.py <task-id> <cell-cwd> <result-path>
# CWD is the suite snapshot; the answer key is fixtures/<task-id>/expected.json:
#   {"questions": {"q1": {"target": ["<raw turk string>"], "canon": ["<CoreNLP canon>"|null]}, ...}}
# and the deliverable is <cell-cwd>/output/answers.json: {"q1": "<answer>", ...}.
#
# A question is correct iff check_denotation passes, exactly as upstream: the predicted
# value matches the target by normalized-string identity, numeric equality (1e-6), or
# date equality. Scoring:
#   question_accuracy = correct questions / total questions   (the gradient)
#   solved            = 1.0 iff every question is correct
# Deterministic; malformed or missing output scores 0 instead of raising.

import json
import os
import re
import sys
import unicodedata
from math import isinf, isnan

DELIVERABLE = "answers.json"


# ─── official evaluator port (normalization + value matching) ───────────────────────────


def normalize(x):
    # Remove diacritics
    x = "".join(c for c in unicodedata.normalize("NFKD", x)
                if unicodedata.category(c) != "Mn")
    # Normalize quotes and dashes
    x = re.sub(r"[‘’´`]", "'", x)
    x = re.sub(r"[“”]", '"', x)
    x = re.sub(r"[‐‑‒–—−]", "-", x)
    while True:
        old_x = x
        # Remove citations
        x = re.sub(r"((?<!^)\[[^\]]*\]|\[\d+\]|[•♦†‡*#+])*$", "", x.strip())
        # Remove details in parenthesis
        x = re.sub(r"(?<!^)( \([^)]*\))*$", "", x.strip())
        # Remove outermost quotation mark
        x = re.sub(r'^"([^"]*)"$', r"\1", x.strip())
        if x == old_x:
            break
    # Remove final '.'
    if x and x[-1] == ".":
        x = x[:-1]
    # Collapse whitespaces and convert to lower case
    x = re.sub(r"\s+", " ", x).lower().strip()
    return x


class StringValue:
    def __init__(self, content):
        self.normalized = normalize(content)

    def match(self, other):
        return self.normalized == other.normalized


class NumberValue:
    def __init__(self, amount, original_string=None):
        if abs(amount - round(amount)) < 1e-6:
            self.amount = int(round(amount))
        else:
            self.amount = float(amount)
        self.normalized = normalize(original_string) if original_string else str(self.amount)

    def match(self, other):
        if self.normalized == other.normalized:
            return True
        if isinstance(other, NumberValue):
            return abs(self.amount - other.amount) < 1e-6
        return False

    @staticmethod
    def parse(text):
        try:
            return int(text)
        except ValueError:
            try:
                amount = float(text)
                assert not isnan(amount) and not isinf(amount)
                return amount
            except (ValueError, AssertionError):
                return None


class DateValue:
    def __init__(self, year, month, day, original_string=None):
        self.ymd = (year, month, day)
        if original_string:
            self.normalized = normalize(original_string)
        else:
            self.normalized = "{}-{}-{}".format(
                year if year != -1 else "xx",
                month if month != -1 else "xx",
                day if day != -1 else "xx")

    def match(self, other):
        if self.normalized == other.normalized:
            return True
        if isinstance(other, DateValue):
            return self.ymd == other.ymd
        return False

    @staticmethod
    def parse(text):
        try:
            ymd = text.lower().split("-")
            assert len(ymd) == 3
            year = -1 if ymd[0] in ("xx", "xxxx") else int(ymd[0])
            month = -1 if ymd[1] == "xx" else int(ymd[1])
            day = -1 if ymd[2] == "xx" else int(ymd[2])
            assert not (year == month == day == -1)
            assert month == -1 or 1 <= month <= 12
            assert day == -1 or 1 <= day <= 31
            return (year, month, day)
        except (AssertionError, ValueError):
            return None


def to_value(original_string, corenlp_value=None):
    if not corenlp_value:
        corenlp_value = original_string
    amount = NumberValue.parse(corenlp_value)
    if amount is not None:
        return NumberValue(amount, original_string)
    ymd = DateValue.parse(corenlp_value)
    if ymd is not None:
        if ymd[1] == ymd[2] == -1:
            return NumberValue(ymd[0], original_string)
        return DateValue(ymd[0], ymd[1], ymd[2], original_string)
    return StringValue(original_string)


def check_denotation(target_values, predicted_values):
    if len(target_values) != len(predicted_values):
        return False
    return all(any(t.match(p) for p in predicted_values) for t in target_values)


# ─── runner ──────────────────────────────────────────────────────────────────────────────


def to_predicted_list(raw):
    """Deliverable value for one question → list of Values (scalars become singletons)."""
    items = raw if isinstance(raw, list) else [raw]
    return [to_value(x if isinstance(x, str) else json.dumps(x)) for x in items]


def main():
    if len(sys.argv) != 4:
        sys.exit("usage: run-eval.py <task-id> <cell-cwd> <result-path>")
    task_id, cell_cwd, result_path = sys.argv[1], sys.argv[2], sys.argv[3]

    with open(os.path.join("fixtures", task_id, "expected.json"), encoding="utf-8") as f:
        questions = json.load(f)["questions"]
    assert questions, "answer key has no questions"

    produced, detail = {}, None
    deliverable = os.path.join(cell_cwd, "output", DELIVERABLE)
    if not os.path.exists(deliverable):
        detail = "output/%s not found" % DELIVERABLE
    else:
        try:
            with open(deliverable, encoding="utf-8") as f:
                produced = json.load(f)
            assert isinstance(produced, dict)
        except (json.JSONDecodeError, UnicodeDecodeError, AssertionError) as e:
            produced = {}
            detail = "output/%s is not a valid JSON object: %s" % (DELIVERABLE, e)

    wrong = []
    for qid, key in questions.items():
        targets = [to_value(t, c) for t, c in zip(key["target"], key["canon"])]
        ok = qid in produced and check_denotation(targets, to_predicted_list(produced[qid]))
        if not ok:
            wrong.append(qid)

    total = len(questions)
    correct = total - len(wrong)
    solved = 1.0 if correct == total else 0.0
    summary = detail or "%d/%d questions correct%s" % (
        correct, total, " (wrong: %s)" % ", ".join(wrong) if wrong else "")
    result = {
        "schemaVersion": 1,
        "tests": [
            {"name": "question_accuracy", "score": round(correct / total, 6), "detail": summary},
            {"name": "solved", "score": solved, "detail": summary},
        ],
    }
    with open(result_path, "w", encoding="utf-8") as f:
        json.dump(result, f, indent=2)


if __name__ == "__main__":
    main()

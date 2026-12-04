"""Test the bot's CLIP filter on the user's three example images.

Expected (per the user's verdicts):
  A image-7d25667a.png (faceless outfit + watermark) -> REJECT
  B image-87215e9b.png (runway model, half face)     -> ACCEPT
  C image-10185eb3.png (creepy face)                  -> REJECT
Run with the venv python: ~/workspace/.clip-test/bin/python test_clip.py
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import bot  # noqa: E402

CASES = [
    ("A faceless-outfit", "image-7d25667a.png", False),
    ("B runway-model", "image-87215e9b.png", True),
    ("C creepy-face", "image-10185eb3.png", False),
]

BASE = os.path.expanduser("~/workspace/user/media_library/image")


def main():
    clf = bot.ensure_classifier()
    if clf is None:
        print("CLASSIFIER FAILED TO LOAD")
        return 1
    print("labels: %d" % len(bot.CLIP_LABELS))
    print("accept prob: %s" % bot.CLIP_ACCEPT_PROB)
    all_ok = True
    for name, fname, expect_accept in CASES:
        path = os.path.join(BASE, fname)
        with open(path, "rb") as f:
            data = f.read()
        ok, label, prob = bot.classify_image(data)
        want = "ACCEPT" if expect_accept else "REJECT"
        got = "ACCEPT" if ok else "REJECT"
        status = "PASS" if ok == expect_accept else "FAIL"
        if status == "FAIL":
            all_ok = False
        print("%s %s: want %s got %s (%s %.2f)" % (status, name, want, got, label, prob))
    print("ALL PASS" if all_ok else "SOME FAILED")
    return 0 if all_ok else 1


if __name__ == "__main__":
    sys.exit(main())

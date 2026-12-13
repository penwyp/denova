"""CLI smoke tests for author-supplied plain manuscripts and workspace JSON."""

import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
import zipfile


PACKER = Path(__file__).resolve().parents[1] / "pack_book.py"


class BookPackTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)

    def pack(self, source, *options):
        dest = self.root / "package.zip"
        subprocess.run([sys.executable, "-B", str(PACKER), str(source), "--description", "An overnight journey",
                        "--output", str(dest), *options], check=True, capture_output=True)
        with zipfile.ZipFile(dest) as package:
            self.assertIsNone(package.testzip())
            manifest = json.loads(package.read("manifest.json"))
            for name, expected in manifest["sha256"].items():
                self.assertEqual(hashlib.sha256(package.read(name)).hexdigest(), expected)
            return json.loads(package.read("workspace.json")), json.loads(package.read("projection.json"))

    def test_invalid_utf8_does_not_replace_a_saved_package(self):
        source = self.root / "story.txt"
        source.write_bytes(b"An unreadable manuscript\xff")
        dest = self.root / "package.zip"
        dest.write_bytes(b"old package")
        result = subprocess.run([sys.executable, "-B", str(PACKER), str(source), "--title", "Night Train",
                                 "--description", "A journey", "--output", str(dest)], capture_output=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(dest.read_bytes(), b"old package")

    def test_utf8_volume_boundaries_and_cards_survive_repackaging(self):
        source = self.root / "story.txt"
        source.write_bytes(("\ufeff第一卷 夜行\r\n第一章 月台\r\n小鹿候车。\r\n第二章 发车\r\n铃响了。\r\n"
                            "卷二：远山\r\n卷首引言。\r\n第一章 山口\r\n起雾了。\r\n"
                            "第三卷第一章 桥\r\n风停了。\r\n第三卷第二章 渡口\r\n船来了。\r\n"
                            "下部 回程 · 第一章 归家\r\n门开了。").encode("utf-8"))
        cards = [{"id": "hero", "kind": "character", "title": "小鹿", "body": "夜班车的乘客。",
                  "tags": [], "refs": [{"s": "C0001", "l": 2}]}]
        card_path = self.root / "cards.json"
        card_path.write_text(json.dumps(cards), encoding="utf-8")
        data, projection = self.pack(source, "--title", "归途", "--cards", str(card_path))
        self.assertEqual([s["arc"] for s in data["sections"]],
                         ["第一卷 夜行", "第一卷 夜行", "卷二：远山", "卷二：远山", "第三卷", "第三卷", "下部 回程"])
        self.assertIn("卷首引言。", data["sections"][2]["text"])
        self.assertEqual([c["path"].split("/")[1] for c in projection["chapters"]],
                         ["v00001-第一卷-夜行", "v00001-第一卷-夜行", "v00002-卷二：远山", "v00002-卷二：远山",
                          "v00003-第三卷", "v00003-第三卷", "v00004-下部-回程"])
        self.assertEqual(data["cards"], cards)
        self.assertEqual(projection["highlights"][0]["name"], "小鹿")
        self.assertIn("C0001 L2", projection["items"][0]["item"]["content"])
        self.assertFalse(projection["items"][0]["item"]["enabled"])
        workspace = self.root / "workspace.json"
        workspace.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
        self.assertEqual(self.pack(workspace), (data, projection))


if __name__ == "__main__":
    unittest.main()

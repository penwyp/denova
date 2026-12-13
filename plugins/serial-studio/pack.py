"""Build a reproducible Denova plugin ZIP with the matching checkout's SDK."""
import argparse
import json
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]


def build(output):
    manifest = json.loads((HERE / "denova.plugin.json").read_text(encoding="utf-8"))
    files = {"denova.plugin.json": HERE / "denova.plugin.json",
             "client.mjs": ROOT / "internal/platform/assets/sdk/client.mjs",
             "LICENSE": ROOT / "LICENSE"}
    for name in manifest["distribution"]["files"]:
        if name in files:
            continue
        entry = HERE / name
        if entry.is_dir():
            for path in sorted(entry.iterdir()):
                if path.suffix in (".json", ".mjs") and not path.name.startswith("."):
                    files[path.relative_to(HERE).as_posix()] = path
        else:
            files[name] = entry
    contents = {}
    for name, path in files.items():
        if path.is_symlink() or not path.is_file() or not path.resolve().is_relative_to(ROOT):
            raise ValueError(f"Invalid plugin file {path}")
        contents[name] = path.read_bytes()
    output.parent.mkdir(exist_ok=True, parents=True)
    with ZipFile(output, "w") as package:
        for name in sorted(contents):
            item = ZipInfo(name, (2026, 1, 1, 0, 0, 0))
            item.create_system = 3
            item.external_attr = 0o100644 << 16
            package.writestr(item, contents[name], compress_type=ZIP_DEFLATED, compresslevel=9)
    print(f"Built {output} ({len(contents)} files)")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=HERE / "dist" / "serial-studio.zip")
    build(parser.parse_args().output)

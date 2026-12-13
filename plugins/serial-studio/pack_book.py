"""Prepare a portable one-click book ZIP using the same projections as Serial Studio."""
import argparse
import hashlib
import json
from pathlib import Path
import subprocess
import tempfile
import zipfile

HERE = Path(__file__).resolve().parent
MIB = 1024 * 1024


def parse_args():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path, help="Workspace JSON or UTF-8 TXT/Markdown")
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--description", required=True, help="Book synopsis for the native bookshelf")
    parser.add_argument("--title", help="Required for TXT or Markdown")
    parser.add_argument("--author", default="")
    parser.add_argument("--resource-version", default="1.0.0", help="Semantic version of this book data release")
    parser.add_argument("--cards", type=Path, help="Card array for a plain manuscript")
    parser.add_argument("--plan", type=Path, help="UTF-8 author plan for a plain manuscript")
    parser.add_argument("--references", type=Path, help="Dedicated folder of Markdown and TSV book materials")
    parser.add_argument("--highlight", action="append", default=[], help="Exact native library name, up to 12")
    parser.add_argument("--locale", default="zh-CN", choices=["zh-CN", "en-US"])
    parser.add_argument("--structure", default="volumes", choices=["chapters", "volumes", "sections"])
    args = parser.parse_args()
    if args.source.suffix.lower() not in (".json", ".md", ".txt") or args.source.stat().st_size > 64*MIB:
        parser.error("Choose a workspace JSON or UTF-8 text manuscript up to 64 MiB")
    if args.source.suffix.lower() == ".json":
        if any((args.title, args.author, args.cards, args.plan)):
            parser.error("JSON workspaces supply their own title, author, cards and plan")
    elif not args.title:
        parser.error("Supply --title for a plain manuscript")
    if args.output.suffix.lower() != ".zip" or not args.description.strip() or len(args.highlight) > 12:
        parser.error("Use a ZIP destination, nonempty description and up to 12 highlights")
    return args


def references(args, data, projection):
    files = {}
    if args.references:
        root = args.references
        if not root.is_dir() or root.is_symlink():
            raise ValueError("Invalid reference folder")
        for path in sorted(root.rglob("*")):
            if path.is_symlink():
                raise ValueError("Symlinks are not allowed")
            relative = path.relative_to(root)
            if any(part.startswith(".") for part in relative.parts):
                continue
            if path.is_file() and path.suffix.lower() in (".md", ".tsv"):
                if path.name.lower() in ("agents.md", "agents.override.md", "claude.md", "gemini.md"):
                    raise ValueError("Agent instructions cannot be imported as references")
                raw = path.read_bytes()
                raw.decode("utf-8")
                if len(raw) > 4*MIB or b"\0" in raw:
                    raise ValueError("Invalid or oversized reference")
                files["references/" + relative.as_posix()] = raw
    overview = "references/00-Overview.md"
    if overview not in files:
        parts = ["# " + data["title"], data["author"], args.description]
        for entry in projection["highlights"]:
            parts.extend(["## " + entry["name"], entry["summary"]])
        parts.extend("- " + path for path in files)
        files[overview] = ("\n\n".join(parts) + "\n").encode()
    if len(files) > 4096 or sum(map(len, files.values())) > 64*MIB:
        raise ValueError("Too many reference documents")
    return files


def pack(args, tmp):
    options = dict(title=args.title, author=args.author, locale=args.locale, structure=args.structure,
                   highlight=args.highlight, plan=args.plan.read_text(encoding="utf-8") if args.plan else "",
                   cards=json.loads(args.cards.read_bytes()) if args.cards else [])
    (tmp / "options.json").write_text(json.dumps(options), encoding="utf-8")
    subprocess.run(["node", str(HERE / "book-projection.mjs"), str(args.source.resolve()), str(tmp)], check=True)
    data = json.loads((tmp / "workspace.json").read_bytes())
    projection = json.loads((tmp / "projection.json").read_bytes())
    files = {name: (tmp / name).read_bytes() for name in ("workspace.json", "projection.json")}
    files.update(references(args, data, projection))
    manifest = dict(format="denova/book-package", version=1, resourceVersion=args.resource_version,
                    pluginVersion=json.loads((HERE / "denova.plugin.json").read_bytes())["version"],
                    sourceHash=data["sourceHash"], title=data["title"], author=data["author"],
                    description=args.description.strip(), structure=(tmp / "structure").read_text(encoding="utf-8"),
                    sha256={name: hashlib.sha256(raw).hexdigest() for name, raw in files.items()})
    files["manifest.json"] = json.dumps(manifest, ensure_ascii=False).encode()
    if len(files["workspace.json"]) > 64*MIB or len(files["projection.json"]) > 32*MIB:
        raise ValueError("Workspace or projection exceeds the host limit")
    archive = tmp / "book.zip"
    with zipfile.ZipFile(archive, "w") as z:
        for name, raw in sorted(files.items()):
            entry = zipfile.ZipInfo(name, (2026, 1, 1, 0, 0, 0))
            entry.external_attr = 0o100600 << 16
            z.writestr(entry, raw, compress_type=zipfile.ZIP_DEFLATED, compresslevel=9)
    if archive.stat().st_size > 64*MIB:
        raise ValueError("ZIP exceeds 64 MiB")
    archive.replace(args.output)
    print(f"Packaged {len(projection['chapters'])} chapters, {len(projection['items'])} library entries, "
          f"{len(data['cards'])} cards, {len(files)-3} reference documents")


if __name__ == "__main__":
    args = parse_args()
    args.output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=args.output.parent) as temp:
        pack(args, Path(temp))

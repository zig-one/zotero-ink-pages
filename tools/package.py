"""Build the installable XPI, Zotero update feed and release checksums."""
import hashlib
import json
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo


ROOT = Path(__file__).resolve().parents[1]
ADDON = ROOT / "addon"
DIST = ROOT / "dist"


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def main():
    manifest = json.loads((ADDON / "manifest.json").read_text(encoding="utf-8"))
    version = manifest["version"]
    spec = manifest["applications"]["zotero"]
    DIST.mkdir(exist_ok=True)
    xpi = DIST / f"ink-pages-{version}.xpi"

    paths = {name: ROOT / name for name in ("LICENSE", "THIRD_PARTY.md")}
    for path in ADDON.rglob("*"):
        if path.is_file() and path.suffix in {".js", ".json", ".css", ".html", ".png", ".svg"}:
            paths[path.relative_to(ADDON).as_posix()] = path

    with ZipFile(xpi, "w") as archive:
        for name, path in sorted(paths.items()):
            # Fix ZIP timestamps and permissions for independent rebuilds.
            member = ZipInfo(name, date_time=(1980, 1, 1, 0, 0, 0))
            member.create_system = 3
            member.external_attr = 0o100644 << 16
            archive.writestr(member, path.read_bytes(), compress_type=ZIP_DEFLATED,
                             compresslevel=9)

    entry = {
        "version": version,
        "update_link": f"{manifest['homepage_url']}/releases/download/v{version}/{xpi.name}",
        "update_hash": f"sha256:{digest(xpi)}",
        "applications": {"zotero": {k: spec[k] for k in ("strict_min_version", "strict_max_version")}},
    }
    feed = DIST / "updates.json"
    feed.write_text(json.dumps({"addons": {spec["id"]: {"updates": [entry]}}}, indent=2) + "\n",
                    encoding="utf-8")
    (DIST / "SHA256SUMS").write_text(
        "".join(f"{digest(path)}  {path.name}\n" for path in (xpi, feed)), encoding="utf-8")
    print(f"Built {xpi.name}, updates.json and SHA256SUMS in dist/")


if __name__ == "__main__":
    main()

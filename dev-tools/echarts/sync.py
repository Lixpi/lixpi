"""Refresh the Apache ECharts gallery snapshot. Never execute downloaded examples.

Run from the repository root inside a container. The catalog and its license go to
packages/lixpi/constants/ts. Thumbnails, license and credits go to
services/documentation/public/chart-examples. Everything is downloaded and checked
before the first write, so a failed download leaves the previous snapshot in place.
"""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import json
import re
from urllib.error import HTTPError
from urllib.parse import quote
from urllib.request import urlopen

revision = "d28faadbb524af6bc9c267f1ef34479e35fd273f"
origin = f"https://raw.githubusercontent.com/apache/echarts-examples/{revision}/"
output = Path("packages/lixpi/constants/ts")
thumbnails = Path("services/documentation/public/chart-examples")
safe_id = re.compile(r"[A-Za-z0-9_-]+(?:/[A-Za-z0-9_-]+)*")


def download(path):
    with urlopen(origin + path, timeout=30) as response:
        return response.read()


def download_optional(path):
    """Return None only when the pinned revision has no such file."""
    try:
        return download(path)
    except HTTPError as error:
        if error.code == 404:
            return None
        raise


def download_thumbnail(key):
    """Look in the example's own gallery first, then in the other one."""
    for folder in folders[key]:
        image = download_optional(f"public/{folder}/thumb/{quote(key)}.webp")
        if image is None:
            continue
        if image[:4] != b"RIFF" or image[8:12] != b"WEBP":
            raise ValueError(f"{key}: the {folder} thumbnail is not a WebP image")
        return image
    return None


for directory in (output, thumbnails.parent):
    if not directory.is_dir():
        raise SystemExit(f"{directory} is missing. Run this script from the repository root.")

examples = {}
folders = {}
for suffix in ("", "-gl"):
    source = download(f"src/data/chart-list-data{suffix}.js").decode()
    for item in json.loads(source.split("export default ", 1)[1].strip().rstrip(";")):
        key = item["id"]
        # The ID becomes a file name, so refuse anything that could leave the folder.
        if not safe_id.fullmatch(key):
            raise ValueError(f"Unexpected example ID: {key!r}")
        category = item.get("category") or ["other"]
        examples[key] = dict(id=key, name=item.get("title") or key,
                             category=category[0] if isinstance(category,list) else category,
                             url="https://echarts.apache.org/examples/en/editor.html?c=" + quote(key))
        folders[key] = ("data-gl", "data") if suffix else ("data", "data-gl")

license_text = download("LICENSE")
notice = download_optional("NOTICE")
with ThreadPoolExecutor(max_workers=8) as pool:
    images = dict(zip(examples, pool.map(download_thumbnail, examples)))
missing = [key for key, image in images.items() if image is None]

credits = f"""Apache ECharts example thumbnails

The .webp files in this folder are unmodified thumbnails from the Apache ECharts examples.
Copyright The Apache Software Foundation. Licensed under the Apache License 2.0; see LICENSE.

Source: https://github.com/apache/echarts-examples
Revision: {revision}
Folders: public/data/thumb and public/data-gl/thumb

Apache ECharts and Apache are trademarks of The Apache Software Foundation.
"""

(output / "ECHARTS-EXAMPLES-LICENSE").write_bytes(license_text)
(output / "chart-examples.json").write_text(json.dumps(list(examples.values()), ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

thumbnails.mkdir(exist_ok=True)
(thumbnails / "LICENSE").write_bytes(license_text)
(thumbnails / "CREDITS.txt").write_text(credits, encoding="utf-8")
if notice is None:
    (thumbnails / "NOTICE").unlink(missing_ok=True)
else:
    (thumbnails / "NOTICE").write_bytes(notice)

current = set()
for key, image in images.items():
    if image is None:
        continue
    target = thumbnails / f"{key}.webp"
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(image)
    current.add(target)

# This folder holds only synced files. Drop thumbnails the pinned revision no longer has.
stale = [path for path in thumbnails.rglob("*.webp") if path not in current]
for path in stale:
    path.unlink()

print(len(examples), sorted(set(row["category"] for row in examples.values())))
print(f"{len(current)} thumbnails written, {len(stale)} stale thumbnails removed")
print(f"{len(missing)} examples have no thumbnail and need an entry in services/documentation/src/charts/sample-preview.ts:")
for key in missing:
    print(f"  {key}")

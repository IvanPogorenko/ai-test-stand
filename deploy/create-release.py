"""Package the three images from the successful Compose smoke run."""
import argparse
import gzip
import hashlib
import json
from pathlib import Path
import re
import shutil
import subprocess


def create_release(directory, revision):
    directory.mkdir(parents=True, exist_ok=True)
    identifiers = {
        service: subprocess.check_output(
            ["docker", "image", "inspect", "--format", "{{.Id}}", f"generation-stand-{service}:1.0.0"],
            text=True,
        ).strip()
        for service in ("app", "runner", "verifier")
    }
    if len(set(identifiers.values())) != 3 or any(
        not re.fullmatch(r"sha256:[a-f0-9]{64}", value) for value in identifiers.values()
    ):
        raise ValueError("Ожидались три отдельных Docker-образа")
    images = {}
    for service, image_id in identifiers.items():
        reference = f"ai-test-stand-{service}:{revision}-{image_id.removeprefix('sha256:')}"
        subprocess.run(["docker", "image", "tag", image_id, reference], check=True)
        images[service] = reference

    archive = directory / "images.tar.gz"
    with subprocess.Popen(["docker", "image", "save", *images.values()], stdout=subprocess.PIPE) as export:
        with gzip.open(archive, "wb", compresslevel=1) as target:
            shutil.copyfileobj(export.stdout, target, length=1024 * 1024)
        if export.wait() != 0:
            raise RuntimeError("Docker не смог экспортировать проверенные образы")
    with archive.open("rb") as source:
        archive_hash = hashlib.file_digest(source, "sha256").hexdigest()
    header = {
        "revision": revision,
        "lockSha256": hashlib.sha256(Path("package-lock.json").read_bytes()).hexdigest(),
        "archiveSha256": archive_hash,
        "archiveBytes": archive.stat().st_size,
        "images": images,
    }
    (directory / "header.json").write_text(json.dumps(header) + "\n", encoding="ascii")
    print(f"Подготовлены три образа, архив {header['archiveBytes'] / (1024 ** 2):.0f} МиБ")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("directory", type=Path)
    parser.add_argument("revision")
    options = parser.parse_args()
    create_release(options.directory, options.revision)

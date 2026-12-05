#!/usr/bin/python3 -I
"""Install one checked release using the server-owned Compose files."""
from datetime import datetime, timezone
from pathlib import Path
from urllib.request import ProxyHandler, build_opener
import fcntl
import hashlib
import json
import os
import platform
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import tomllib

ROOT = Path("/srv/ai-test-stand")
PROJECT = "ai-test-stand-production"
SERVICES = ("app", "runner", "verifier")
ENVIRONMENT = ROOT / "results/environment.json"
ACTIVE = ROOT / "release.env"
GIB = 1024 ** 3
MAX_ARCHIVE_BYTES = 3 * GIB


def read_release(source):
    raw = source.readline(8193)
    if len(raw) > 8192 or not raw.endswith(b"\n"):
        raise ValueError("Ожидалась строка манифеста релиза до 8192 байт")
    release = json.loads(raw)
    if not isinstance(release, dict):
        raise ValueError("Ожидался JSON-объект релиза")
    for key, pattern in {
        "revision": r"[a-f0-9]{40}",
        "lockSha256": r"[a-f0-9]{64}",
        "archiveSha256": r"[a-f0-9]{64}",
    }.items():
        if not isinstance(release.get(key), str) or not re.fullmatch(pattern, release[key]):
            raise ValueError(f"Недопустимое поле запроса {key}")
    size = release.get("archiveBytes")
    if type(size) is not int or not 0 < size <= MAX_ARCHIVE_BYTES:
        raise ValueError("Ожидался архив образов размером до 3 ГиБ")
    images = release.get("images")
    if not isinstance(images, dict) or set(images) != set(SERVICES):
        raise ValueError("Ожидались теги трёх образов стенда")
    for service, reference in images.items():
        prefix = f"ai-test-stand-{service}:{release['revision']}-"
        if not isinstance(reference, str) or not re.fullmatch(re.escape(prefix) + r"[a-f0-9]{64}", reference):
            raise ValueError(f"Недопустимый тег образа {service}")
    return release


def docker(args, env, *, capture=False, timeout=120):
    result = subprocess.run(
        ["docker", *args], cwd=ROOT, env=env, stdin=subprocess.DEVNULL, text=True,
        stdout=subprocess.PIPE if capture else None,
        check=True, timeout=timeout,
    )
    return result.stdout.strip() if capture else None


def compose(release_file, args, env, **options):
    return docker([
        "compose", "--project-name", PROJECT, "--env-file", str(release_file),
        "-f", "compose.yaml", "-f", "compose.deploy.yaml", *args,
    ], env, **options)


def check_disk(env):
    info = json.loads(docker(["info", "--format", "{{json .}}"], env, capture=True))
    images_path = Path(info["DockerRootDir"])
    if any("io.containerd.snapshotter" in str(row) for row in (info.get("DriverStatus") or [])):
        config_path = Path("/etc/containerd/config.toml")
        config = tomllib.loads(config_path.read_text()) if config_path.is_file() else {}
        images_path = Path(config.get("root", "/var/lib/containerd"))
    if shutil.disk_usage(images_path).free < 5 * GIB:
        raise RuntimeError(f"Для загрузки образов нужно не менее 5 ГиБ на {images_path}")
    if shutil.disk_usage(ENVIRONMENT.parent).free < GIB:
        raise RuntimeError("В каталоге результатов нужен минимум 1 ГиБ свободного места")


def check_idle():
    for pattern in ("operations/*.json", "runs/*/manifest.json"):
        for path in ENVIRONMENT.parent.glob(pattern):
            if json.loads(path.read_text(encoding="utf-8")).get("status") in {"queued", "running"}:
                raise RuntimeError("Стенд выполняет прогон. Повтори деплой после его завершения.")


def receive_archive(source, release, archive):
    remaining = release["archiveBytes"]
    received = hashlib.sha256()
    with archive.open("wb") as target:
        while remaining:
            chunk = source.read(min(1024 * 1024, remaining))
            if not chunk:
                raise ValueError("Передача архива образов прервалась")
            target.write(chunk)
            received.update(chunk)
            remaining -= len(chunk)
    if source.read(1) or received.hexdigest() != release["archiveSha256"]:
        raise ValueError("Размер или SHA-256 полученного архива не совпадает с манифестом")


def validate_archive(archive, references):
    metadata = {}
    with tarfile.open(archive, "r|gz") as package:
        for entry in package:
            name = entry.name.removeprefix("./")
            if name not in {"manifest.json", "index.json", "repositories"}:
                continue
            if name in metadata or not entry.isfile() or entry.size > 128 * 1024:
                raise ValueError(f"Недопустимые метаданные Docker-архива: {name}")
            metadata[name] = json.load(package.extractfile(entry))
    allowed = set(references)
    entries = metadata.get("manifest.json")
    if not isinstance(entries, list) or len(entries) != len(allowed):
        raise ValueError("В архиве ожидались ровно три образа")
    tags = [item.get("RepoTags") or [] for item in entries]
    if any(len(values) != 1 for values in tags) or {
        values[0].removeprefix("docker.io/library/") for values in tags
    } != allowed:
        raise ValueError("Теги образов в архиве отличаются от манифеста релиза")

    for repository, versions in metadata.get("repositories", {}).items():
        if any(f"{repository}:{tag}".removeprefix("docker.io/library/") not in allowed for tag in versions):
            raise ValueError("Архив содержит посторонний репозиторий")

    short_tags = {reference.split(":", 1)[1] for reference in allowed}
    descriptors = metadata.get("index.json", {}).get("manifests", [])
    for descriptor in descriptors:
        annotations = descriptor.get("annotations", {})
        name = annotations.get("io.containerd.image.name")
        ref = annotations.get("org.opencontainers.image.ref.name")
        if name is not None and name.removeprefix("docker.io/library/") not in allowed:
            raise ValueError("Индекс архива содержит посторонний образ")
        if ref is not None and ref.removeprefix("docker.io/library/") not in allowed | short_tags:
            raise ValueError("Индекс архива содержит посторонний тег")


def install_images(source, release, temp, env):
    if shutil.disk_usage(temp).free < release["archiveBytes"] + GIB:
        raise RuntimeError("На томе стенда недостаточно места для временного архива")
    archive = temp / "images.tar.gz"
    print("Принимаю архив проверенных образов", flush=True)
    receive_archive(source, release, archive)
    validate_archive(archive, release["images"].values())
    docker(["image", "load", "--input", str(archive)], env, timeout=900)
    archive.unlink()
    for reference in release["images"].values():
        docker(["image", "inspect", reference], env, capture=True)


def capture_environment(release, env_file, env):
    settings = json.loads(compose(env_file, ["config", "--format", "json"], env, capture=True))
    engine = json.loads(docker(["version", "--format", "{{json .Server}}"], env, capture=True))
    info = json.loads(docker(["info", "--format", "{{json .}}"], env, capture=True))
    images = {}
    bases = {}
    for service, reference in release["images"].items():
        image, = json.loads(docker(["image", "inspect", reference], env, capture=True))
        limits = settings["services"][service]
        images[service] = {
            "configured": reference, "id": image["Id"], "digests": image.get("RepoDigests") or [],
            "platform": image["Os"] + "/" + image["Architecture"],
            "limits": {"cpus": limits["cpus"], "memoryBytes": limits["mem_limit"]},
        }
        bases[service] = (image["Config"].get("Labels") or {}).get("org.opencontainers.image.base.name")
    return {
        "capturedAt": datetime.now(timezone.utc).isoformat(),
        "gitCommit": release["revision"], "gitDirty": False, "lockSha256": release["lockSha256"],
        "images": images, "baseImages": bases,
        "docker": {
            "version": engine["Version"], "architecture": engine["Arch"], "os": engine["Os"],
            "compose": compose(env_file, ["version", "--short"], env, capture=True),
        },
        "host": {
            "os": platform.system(), "release": platform.release(), "arch": platform.machine(),
            "cpu": info.get("CPUModel"), "cpus": info["NCPU"], "memoryBytes": info["MemTotal"],
        },
    }


def restore(previous, candidate, env):
    if previous.is_file():
        compose(previous, ["up", "-d", "--no-build", "--pull", "never", "--wait", "--wait-timeout", "120"], env, timeout=180)
        print("Предыдущий релиз снова запущен", flush=True)
    else:
        compose(candidate, ["down"], env)
        print("Тестовые контейнеры первого релиза остановлены", flush=True)


def write_environment(content):
    with tempfile.NamedTemporaryFile(dir=ENVIRONMENT.parent, delete=False) as file:
        metadata = Path(file.name)
        file.write(content)
    try:
        metadata.chmod(0o644)
        metadata.replace(ENVIRONMENT)
    finally:
        metadata.unlink(missing_ok=True)


def rollout(source, release, temp):
    env = {"PATH": "/usr/sbin:/usr/bin:/sbin:/bin:/usr/local/sbin:/usr/local/bin", "HOME": "/root"}
    check_disk(env)
    check_idle()
    install_images(source, release, temp, env)
    check_idle()

    candidate = temp / "release.env"
    candidate.write_text("".join(
        f"STAND_{service.upper()}_IMAGE={release['images'][service]}\n" for service in SERVICES
    ), encoding="ascii")

    previous_environment = ENVIRONMENT.read_bytes() if ENVIRONMENT.is_file() else None
    installed_environment = False
    try:
        compose(candidate, ["up", "-d", "--no-build", "--pull", "never", "--wait", "--wait-timeout", "120"], env, timeout=180)
        http = build_opener(ProxyHandler({}))
        for port in (8080, 4173):
            with http.open(f"http://127.0.0.1:{port}/health", timeout=5) as response:
                if json.load(response).get("ok") is not True:
                    raise RuntimeError(f"Проверка HTTP на порту {port} завершилась ошибкой")
        payload = capture_environment(release, candidate, env)
        write_environment((json.dumps(payload, indent=2) + "\n").encode())
        installed_environment = True
        candidate.replace(ACTIVE)
    except Exception as error:
        if installed_environment:
            if previous_environment is None:
                ENVIRONMENT.unlink(missing_ok=True)
            else:
                write_environment(previous_environment)
        try:
            restore(ACTIVE, candidate, env)
        except Exception as rollback_error:
            raise RuntimeError(f"{error}. Ошибка восстановления: {rollback_error}") from rollback_error
        raise
    print(f"Готов релиз {release['revision']}", flush=True)


def main():
    if os.geteuid() != 0 or len(sys.argv) != 1:
        raise RuntimeError("Ожидается запуск установленной команды через sudo без аргументов")
    source = sys.stdin.buffer
    release = read_release(source)
    with (ROOT / ".deploy.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        with tempfile.TemporaryDirectory(prefix=".release-", dir=ROOT) as temp:
            rollout(source, release, Path(temp))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(f"Деплой не завершён: {error}", file=sys.stderr)
        sys.exit(1)

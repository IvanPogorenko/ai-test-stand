#!/usr/bin/python3 -I
"""Install one checked release using the server-owned Compose files."""
from datetime import datetime, timezone
from pathlib import Path
from urllib.request import ProxyHandler, build_opener
import fcntl
import json
import os
import platform
import re
import shutil
import subprocess
import sys
import tempfile
import tomllib

ROOT = Path("/srv/ai-test-stand")
PROJECT = "ai-test-stand-production"
REGISTRY = "ghcr.io/ivanpogorenko/ai-test-stand"
IMAGE_REPOSITORIES = {
    "app": f"{REGISTRY}-app",
    "runner": f"{REGISTRY}-build-runner",
    "verifier": f"{REGISTRY}-verifier",
}
SERVICES = tuple(IMAGE_REPOSITORIES)
ENVIRONMENT = ROOT / "results/environment.json"
ACTIVE = ROOT / "release.env"
GIB = 1024 ** 3


def read_release():
    raw = sys.stdin.buffer.read(8193)
    if len(raw) > 8192:
        raise ValueError("Слишком большой запрос на деплой")
    release = json.loads(raw)
    if not isinstance(release, dict):
        raise ValueError("Ожидался JSON-объект релиза")
    for key, pattern in {
        "revision": r"[a-f0-9]{40}",
        "lockSha256": r"[a-f0-9]{64}",
        "actor": r"[A-Za-z0-9_-]+(?:\[bot\])?",
        "token": r"[A-Za-z0-9_-]{16,512}",
    }.items():
        if not re.fullmatch(pattern, release.get(key, "")):
            raise ValueError(f"Недопустимое поле запроса {key}")
    images = release.get("images")
    if not isinstance(images, dict) or set(images) != set(SERVICES):
        raise ValueError("Ожидались digest трёх сервисов стенда")
    for service, repository in IMAGE_REPOSITORIES.items():
        pattern = re.escape(f"{repository}@sha256:") + r"[a-f0-9]{64}"
        if not isinstance(images[service], str) or not re.fullmatch(pattern, images[service]):
            raise ValueError(f"Ожидался digest образа {service} этого репозитория")
    return release


def docker(args, env, *, capture=False, stdin=None, timeout=120):
    result = subprocess.run(
        ["docker", *args], cwd=ROOT, env=env, input=stdin, text=True,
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


def rollout(release, temp):
    env = {"PATH": "/usr/sbin:/usr/bin:/sbin:/bin:/usr/local/sbin:/usr/local/bin",
           "HOME": "/root", "DOCKER_CONFIG": str(temp / "docker")}
    candidate = temp / "release.env"
    candidate.write_text("".join(
        f"STAND_{service.upper()}_IMAGE={release['images'][service]}\n" for service in SERVICES
    ), encoding="ascii")
    check_disk(env)
    check_idle()
    token = release.pop("token")
    docker(["login", "ghcr.io", "-u", release["actor"], "--password-stdin"], env, stdin=token + "\n")
    del token
    compose(candidate, ["pull"], env, timeout=900)
    check_idle()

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
    release = read_release()
    with (ROOT / ".deploy.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        with tempfile.TemporaryDirectory(prefix=".release-", dir=ROOT) as temp:
            rollout(release, Path(temp))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(f"Деплой не завершён: {error}", file=sys.stderr)
        sys.exit(1)

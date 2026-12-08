#!/usr/bin/env python3
"""yi-omp-agent — consume agent.* events, run oh-my-pi, publish agent.omp.

Mirrors yi-pi-agent. Python 3 standard library only, so it runs on hosts
without C development headers.
"""

import getpass
import hashlib
import json
import os
import re
import shlex
import signal
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone

VERSION = "0.1.0"
MAX_PROMPT = 65536
MAX_STDERR = 8192
UUID_RE = re.compile(
    r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$"
)

DEFAULTS = {
    "consumer": "omp-agent",
    "patterns": r"^agent\.",
    "types": "",
    "command": "",
    "args": "--print --mode text",
    "workdir": "~/.local/state/yi-omp-agent/work",
    "timeout": 300,
    "max_output": 20000,
    "poll_timeout": 25,
    "skip_history": True,
    "session": "",
    "result_type": "agent.omp",
    "error_type": "agent.omp",
    "source": "omp-agent",
}


class ConfigError(Exception):
    pass


def log(message):
    print("yi-omp-agent: " + message, file=sys.stderr, flush=True)


def config_home():
    base = os.environ.get("XDG_CONFIG_HOME")
    if not base:
        base = os.path.expanduser("~/.config")
    return os.path.join(base, "yi")


def bus_config_path():
    return os.path.join(config_home(), "bus.conf")


def tool_config_path():
    return os.path.join(config_home(), "omp-agent.conf")


def expand_home(path):
    return os.path.expanduser(path) if path else path


def read_ini(path, strict):
    """Parse key = value lines. strict=True rejects sections/unknown shape."""
    values = {}
    if not os.path.exists(path):
        return values
    with open(path, encoding="utf-8") as handle:
        for number, raw in enumerate(handle, 1):
            line = raw.strip()
            if not line or line.startswith("#") or line.startswith(";"):
                continue
            if line.startswith("["):
                if strict:
                    raise ConfigError(f"{path}:{number}: sections are not supported")
                continue
            if "=" not in line:
                raise ConfigError(f"{path}:{number}: expected key = value")
            key, value = line.split("=", 1)
            key = key.strip()
            value = value.strip()
            if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
                value = value[1:-1]
            if not key:
                raise ConfigError(f"{path}:{number}: empty key")
            values[key.lower()] = value
    return values


def write_atomic(path, text, mode):
    directory = os.path.dirname(path) or "."
    os.makedirs(directory, mode=0o700, exist_ok=True)
    temporary = path + ".tmp." + str(os.getpid())
    descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, mode)
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
            handle.write(text)
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(temporary, mode)
        os.replace(temporary, path)
    except Exception:
        try:
            os.unlink(temporary)
        except OSError:
            pass
        raise


def parse_bool(value, name):
    lowered = str(value).strip().lower()
    if lowered in ("true", "yes", "on", "1"):
        return True
    if lowered in ("false", "no", "off", "0"):
        return False
    raise ConfigError(f"{name} must be true or false")


def parse_int(value, name, minimum, maximum):
    try:
        number = int(str(value).strip())
    except ValueError:
        raise ConfigError(f"{name} must be an integer") from None
    if number < minimum or number > maximum:
        raise ConfigError(f"{name} must be {minimum}..{maximum}")
    return number


def split_list(value):
    return [item.strip() for item in value.split(",") if item.strip()]


class Bus:
    def __init__(self):
        values = read_ini(bus_config_path(), strict=False)
        scheme = values.get("scheme", "http").strip() or "http"
        host = values.get("host", "127.0.0.1").strip() or "127.0.0.1"
        port = values.get("port", "9092").strip() or "9092"
        token = values.get("token", "")
        url = values.get("url", "").strip()

        env_url = os.environ.get("YI_URL", "").strip()
        env_token = os.environ.get("YI_TOKEN", "").strip()
        if env_url:
            url = env_url
        if env_token:
            token = env_token

        if url:
            self.base = url.rstrip("/")
        else:
            self.base = f"{scheme}://{host}:{port}"
        self.token = token

    def request(self, method, path, body=None, timeout=30):
        data = None
        if body is not None:
            data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        request = urllib.request.Request(self.base + path, data=data, method=method)
        if data is not None:
            request.add_header("Content-Type", "application/json")
        if self.token:
            request.add_header("Authorization", "Bearer " + self.token)
        try:
            with urllib.request.urlopen(request, timeout=timeout) as response:
                return response.status, response.read()
        except urllib.error.HTTPError as error:
            return error.code, error.read()


class Config:
    def __init__(self):
        self.bus = Bus()
        self.path = os.environ.get("YI_OMP_CONFIG") or tool_config_path()

    def apply_defaults(self):
        fallback = os.path.expanduser("~/.bun/bin/omp")
        self.consumer = DEFAULTS["consumer"]
        self.patterns = [DEFAULTS["patterns"]]
        self.types = []
        self.command = fallback if os.access(fallback, os.X_OK) else "omp"
        self.args = DEFAULTS["args"]
        self.workdir = os.path.expanduser(DEFAULTS["workdir"])
        self.timeout = DEFAULTS["timeout"]
        self.max_output = DEFAULTS["max_output"]
        self.poll_timeout = DEFAULTS["poll_timeout"]
        self.skip_history = True
        self.session = ""
        self.result_type = DEFAULTS["result_type"]
        self.error_type = DEFAULTS["error_type"]
        self.source = DEFAULTS["source"]

    def load(self, path, required=True):
        if not os.path.exists(path):
            if required:
                raise ConfigError(f"cannot read config {path}")
            values = {}
        else:
            values = read_ini(path, strict=True)
        self.path = path
        known = set(DEFAULTS)
        for key in values:
            if key not in known:
                raise ConfigError(f"{path}: unknown key '{key}'")

        self.consumer = values.get("consumer", DEFAULTS["consumer"]).strip()
        if not self.consumer:
            raise ConfigError("consumer must not be empty")
        self.patterns = split_list(values.get("patterns", DEFAULTS["patterns"]))
        self.types = split_list(values.get("types", DEFAULTS["types"]))
        if not self.patterns and not self.types:
            raise ConfigError("types or patterns is required")
        if len(self.patterns) > 64:
            raise ConfigError("patterns must contain at most 64 items")

        self.command = expand_home(
            values.get("command", DEFAULTS["command"]).strip()
        )
        if not self.command:
            fallback = os.path.expanduser("~/.bun/bin/omp")
            self.command = fallback if os.access(fallback, os.X_OK) else "omp"
        self.args = values.get("args", DEFAULTS["args"])
        self.workdir = expand_home(
            values.get("workdir", DEFAULTS["workdir"]).strip()
        ) or os.path.expanduser(DEFAULTS["workdir"])
        self.timeout = parse_int(
            values.get("timeout", DEFAULTS["timeout"]), "timeout", 5, 1800
        )
        self.max_output = parse_int(
            values.get("max_output", DEFAULTS["max_output"]),
            "max_output", 1024, 1048576,
        )
        self.poll_timeout = parse_int(
            values.get("poll_timeout", DEFAULTS["poll_timeout"]),
            "poll_timeout", 1, 60,
        )
        self.skip_history = parse_bool(
            values.get("skip_history", "true"), "skip_history"
        )
        self.session = values.get("session", "").strip()
        if self.session and not UUID_RE.match(self.session):
            raise ConfigError("session must be a lowercase UUID")
        self.result_type = values.get(
            "result_type", DEFAULTS["result_type"]
        ).strip()
        self.error_type = values.get("error_type", DEFAULTS["error_type"]).strip()
        self.source = values.get("source", DEFAULTS["source"]).strip()
        if not self.result_type or not self.error_type or not self.source:
            raise ConfigError("result_type, error_type and source must not be empty")


def json_escape_free(text):
    return text if text is not None else ""


def flatten(text):
    return re.sub(r"\s+", " ", text or "").strip()


def utc_now():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def event_id(source, published_type, request_id):
    material = f"{source}\x1f{published_type}\x1f{request_id}".encode("utf-8")
    return hashlib.sha256(material).hexdigest()[:32]


def api_error(cfg, method, path, status):
    log(f"{method} {path} failed with HTTP {status}")


def register(cfg):
    path = "/consumers/" + urllib.parse.quote(cfg.consumer, safe="")
    body = {"types": cfg.types, "patterns": cfg.patterns}
    status, _ = cfg.bus.request("PUT", path, body)
    created = status == 201
    if status == 409:
        cfg.bus.request("DELETE", path)
        status, _ = cfg.bus.request("PUT", path, body)
        created = status == 201
    if status not in (200, 201):
        api_error(cfg, "PUT", path, status)
        raise RuntimeError("cannot register consumer")
    log(f"registered consumer '{cfg.consumer}' "
        f"({len(cfg.types)} types, {len(cfg.patterns)} patterns)")
    return created


def consumer_next(cfg, timeout):
    path = (
        "/consumers/" + urllib.parse.quote(cfg.consumer, safe="")
        + "/next?timeout=" + str(timeout)
    )
    status, body = cfg.bus.request("GET", path, timeout=timeout + 5)
    if status == 204:
        return None
    if status != 200:
        api_error(cfg, "GET", path, status)
        raise RuntimeError("cannot fetch the next event")
    payload = json.loads(body.decode("utf-8"))
    # The bus wraps the event: {"event": {...}}
    if isinstance(payload, dict) and isinstance(payload.get("event"), dict):
        return payload["event"]
    return payload


def ack(cfg, event_id_value):
    path = "/consumers/" + urllib.parse.quote(cfg.consumer, safe="") + "/ack"
    status, _ = cfg.bus.request("POST", path, {"id": event_id_value})
    if status not in (200, 204):
        api_error(cfg, "POST", path, status)
        return False
    log(f"ack {event_id_value[:8]}")
    return True


def nack(cfg, event_id_value, message):
    path = "/consumers/" + urllib.parse.quote(cfg.consumer, safe="") + "/nack"
    status, _ = cfg.bus.request(
        "POST", path, {"id": event_id_value, "error": message}
    )
    if status not in (200, 204):
        api_error(cfg, "POST", path, status)


def publish(cfg, event):
    path = "/events"
    for attempt in range(3):
        try:
            status, _ = cfg.bus.request("POST", path, event, timeout=10)
        except urllib.error.URLError as error:
            log(f"publish failed: {error.reason}")
            status = 0
        if status in (200, 201):
            return True
        if status:
            api_error(cfg, "POST", path, status)
        if attempt < 2:
            time.sleep(0.5)
    return False


def drain_history(cfg):
    if not cfg.skip_history:
        return
    skipped = 0
    while True:
        try:
            event = consumer_next(cfg, 0.2)
        except Exception as error:  # noqa: BLE001 - keep starting up
            log(f"drain stopped: {error}")
            break
        if event is None:
            break
        identifier = str(event.get("id", ""))
        if not identifier or not ack(cfg, identifier):
            break
        skipped += 1
    if skipped:
        log(f"skipped {skipped} existing event(s) on first registration")


def classify_session(cfg, event_data):
    request_session = event_data.get("session") if isinstance(event_data, dict) else None
    request_session = request_session.strip() if isinstance(request_session, str) else ""
    if request_session:
        if not UUID_RE.match(request_session):
            return None, "none", "invalid data.session (expected lowercase UUID)"
        return request_session, "request", None
    if cfg.session:
        return cfg.session, "config", None
    return None, "none", None


def build_argv(cfg, session, prompt):
    args = shlex.split(cfg.args)
    if session:
        cleaned = []
        index = 0
        while index < len(args):
            item = args[index]
            if item == "--no-session":
                index += 1
                continue
            if item in ("--session-id", "--session"):
                index += 2
                continue
            if item.startswith("--session-id=") or item.startswith("--session="):
                index += 1
                continue
            cleaned.append(item)
            index += 1
        cleaned += ["--session-id", session]
        args = cleaned
    else:
        has_session_flag = any(
            item in ("--no-session", "--session-id", "--session",
                     "--continue", "-c", "--resume", "-r")
            or item.startswith("--session-id=")
            or item.startswith("--session=")
            for item in args
        )
        if not has_session_flag:
            args.append("--no-session")
    return [cfg.command] + args + [prompt]


def run_omp(cfg, argv):
    env = os.environ.copy()
    command_dir = os.path.dirname(cfg.command)
    if command_dir:
        env["PATH"] = command_dir + ":" + env.get("PATH", "")
    os.makedirs(cfg.workdir, mode=0o700, exist_ok=True)

    started = time.monotonic()
    timed_out = False
    stderr_extra = ""
    try:
        process = subprocess.Popen(
            argv,
            cwd=cfg.workdir,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=env,
            start_new_session=True,
        )
    except OSError as error:
        return {
            "success": False,
            "output": "",
            "stderr": "",
            "error": f"cannot execute {cfg.command}: {error}",
            "exit_code": 127,
            "duration_ms": 0,
            "timed_out": False,
            "truncated": False,
        }

    try:
        out, err = process.communicate(timeout=cfg.timeout)
    except subprocess.TimeoutExpired:
        timed_out = True
        try:
            os.killpg(process.pid, signal.SIGTERM)
        except OSError:
            pass
        try:
            out, err = process.communicate(timeout=5)
        except subprocess.TimeoutExpired:
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except OSError:
                pass
            out, err = process.communicate()
            stderr_extra = " (killed after SIGKILL)"

    duration_ms = int((time.monotonic() - started) * 1000)
    truncated = len(out) > cfg.max_output
    output = out[: cfg.max_output].decode("utf-8", "replace")
    stderr_text = err[:MAX_STDERR].decode("utf-8", "replace") + stderr_extra

    success = (not timed_out) and process.returncode == 0
    if timed_out:
        error_message = f"timed out after {cfg.timeout}s"
    elif process.returncode != 0:
        error_message = f"omp exited with code {process.returncode}"
    else:
        error_message = ""

    return {
        "success": success,
        "output": output,
        "stderr": stderr_text,
        "error": error_message,
        "exit_code": process.returncode,
        "duration_ms": duration_ms,
        "timed_out": timed_out,
        "truncated": truncated,
    }


def build_event(cfg, event, published_type, result, prompt, session,
                session_source):
    data = {
        "text": prompt,
        "request_id": string_field(event, "id"),
        "request_source": string_field(event, "source"),
        "request_types": list_field(event, "types"),
        "prompt": prompt,
    }
    if result["success"]:
        data["output"] = result["output"]
    else:
        data["error"] = result["error"] or "omp failed"
        data["stderr"] = result["stderr"]
    data["exit_code"] = result["exit_code"]
    data["duration_ms"] = result["duration_ms"]
    if result["success"]:
        data["truncated"] = result["truncated"]
        data["status"] = "ok"
    else:
        data["timed_out"] = result["timed_out"]
        data["status"] = "error"
    data["session"] = session if session else None
    data["session_source"] = session_source

    text = flatten(prompt)
    detail = flatten(result["output"] if result["success"] else result["error"])
    if detail:
        text = f"{text} → {detail}" if text else detail
    data["text"] = text

    return {
        "id": event_id(cfg.source, published_type, data["request_id"]),
        "source": cfg.source,
        "types": [published_type],
        "time": utc_now(),
        "data": data,
    }


def string_field(event, key):
    value = event.get(key)
    return value if isinstance(value, str) else ""


def list_field(event, key):
    value = event.get(key)
    if not isinstance(value, list):
        return []
    return [item for item in value if isinstance(item, str)]


def event_text(event):
    data = event.get("data")
    if not isinstance(data, dict):
        return ""
    for key in ("text", "prompt", "instruction"):
        value = data.get(key)
        if isinstance(value, str) and value.strip():
            return value
    return ""


def handle_event(cfg, event):
    identifier = string_field(event, "id")
    if not identifier:
        log("event without id; skipping")
        return
    types = list_field(event, "types")
    if cfg.result_type in types or cfg.error_type in types:
        log(f"event {identifier[:8]} is a result/error type; ack and skip")
        ack(cfg, identifier)
        return

    prompt = event_text(event)
    session, session_source, session_error = classify_session(
        cfg, event.get("data") if isinstance(event.get("data"), dict) else {}
    )

    if session_error:
        result = {
            "success": False,
            "output": "",
            "stderr": "",
            "error": session_error,
            "exit_code": 1,
            "duration_ms": 0,
            "timed_out": False,
            "truncated": False,
        }
        published = publish(cfg, build_event(
            cfg, event, cfg.error_type, result, prompt, None, "none"))
        if published:
            ack(cfg, identifier)
        else:
            nack(cfg, identifier, "publish failed")
        return

    if not prompt:
        result = {
            "success": False,
            "output": "",
            "stderr": "",
            "error": "missing data.text",
            "exit_code": 1,
            "duration_ms": 0,
            "timed_out": False,
            "truncated": False,
        }
        published = publish(cfg, build_event(
            cfg, event, cfg.error_type, result, prompt, session, session_source))
        if published:
            ack(cfg, identifier)
        else:
            nack(cfg, identifier, "publish failed")
        return

    if len(prompt.encode("utf-8")) > MAX_PROMPT:
        result = {
            "success": False,
            "output": "",
            "stderr": "",
            "error": "prompt is too large",
            "exit_code": 1,
            "duration_ms": 0,
            "timed_out": False,
            "truncated": False,
        }
        published = publish(cfg, build_event(
            cfg, event, cfg.error_type, result, prompt, session, session_source))
        if published:
            ack(cfg, identifier)
        else:
            nack(cfg, identifier, "publish failed")
        return

    argv = build_argv(cfg, session, prompt)
    result = run_omp(cfg, argv)
    log(f"omp finished in {result['duration_ms']}ms "
        f"(exit {result['exit_code']}"
        f"{', timed out' if result['timed_out'] else ''})")

    published_type = cfg.result_type if result["success"] else cfg.error_type
    payload = build_event(cfg, event, published_type, result, prompt, session,
                          session_source)
    if publish(cfg, payload):
        log(f"published {published_type} for request {identifier[:8]}")
        ack(cfg, identifier)
    else:
        nack(cfg, identifier, "publish failed")


def read_answer(prompt, default):
    suffix = f" [{default}]" if default else ""
    try:
        line = input(f"{prompt}{suffix}: ")
    except EOFError:
        print()
        return default
    line = line.strip()
    return line if line else default


def read_secret(prompt, default_set):
    suffix = " [已设置,回车保留]" if default_set else ""
    if sys.stdin.isatty():
        try:
            value = getpass.getpass(f"{prompt}{suffix}: ")
        except EOFError:
            print()
            return None
        return value.strip() or None
    try:
        line = input(f"{prompt}{suffix}: ")
    except EOFError:
        print()
        return None
    line = line.strip()
    return line or None


def read_yes_no(prompt, default):
    answer = read_answer(prompt, "Y" if default else "N").lower()
    return answer in ("y", "yes", "是")


def health_check(bus):
    try:
        status, _ = bus.request("GET", "/healthz", timeout=3)
        return status == 200
    except Exception as error:  # noqa: BLE001 - display the reason
        log(f"health check failed: {error}")
        return False


def write_bus_config(scheme, host, port, token):
    text = (
        "# ~/.config/yi/bus.conf -- Yi bus connection (shared)\n"
        "# Written by yi-omp-agent init; keep it private (0600).\n"
        "\n"
        f"scheme = {scheme}\n"
        f"host = {host}\n"
        f"port = {port}\n"
        f"token = {token}\n"
    )
    write_atomic(bus_config_path(), text, 0o600)


def write_tool_config(cfg, consumer, patterns, command, args, workdir,
                      timeout, session):
    text = (
        "# ~/.config/yi/omp-agent.conf -- yi-omp-agent\n"
        "# Bus address and token live in ~/.config/yi/bus.conf.\n"
        "\n"
        f"consumer = {consumer}\n"
        f"patterns = {patterns}\n"
        "types =\n"
        f"command = {command}\n"
        f"args = {args}\n"
        f"workdir = {workdir}\n"
        f"timeout = {timeout}\n"
        f"max_output = {cfg.max_output}\n"
        f"poll_timeout = {cfg.poll_timeout}\n"
        f"skip_history = {'true' if cfg.skip_history else 'false'}\n"
        f"session = {session}\n"
        f"result_type = {cfg.result_type}\n"
        f"error_type = {cfg.error_type}\n"
        f"source = {cfg.source}\n"
    )
    write_atomic(tool_config_path(), text, 0o600)


def run_command(argv):
    try:
        completed = subprocess.run(argv, check=False)
        return completed.returncode
    except OSError as error:
        log(f"cannot run {' '.join(argv)}: {error}")
        return 127


def deploy_service(cfg):
    source = os.path.realpath(__file__)
    target = os.path.expanduser("~/.local/bin/yi-omp-agent")
    if os.path.realpath(target) != source:
        os.makedirs(os.path.dirname(target), mode=0o755, exist_ok=True)
        with open(source, encoding="utf-8") as handle:
            content = handle.read()
        temporary = target + ".tmp." + str(os.getpid())
        with open(temporary, "w", encoding="utf-8") as handle:
            handle.write(content)
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(temporary, 0o755)
        os.replace(temporary, target)
        log(f"installed binary to {target}")

    unit = (
        "[Unit]\n"
        "Description=Yi omp agent (consumer + producer)\n"
        "Documentation=https://github.com/gresces/Yi-Tools/blob/main/tools/yi-omp-agent/README.md\n"
        "After=network-online.target\n"
        "Wants=network-online.target\n"
        "\n"
        "[Service]\n"
        "Type=simple\n"
        f"ExecStart={target}\n"
        "Restart=on-failure\n"
        "RestartSec=15s\n"
        "\n"
        "[Install]\n"
        "WantedBy=default.target\n"
    )
    unit_path = os.path.join(
        os.environ.get("XDG_CONFIG_HOME", os.path.expanduser("~/.config")),
        "systemd", "user", "yi-omp-agent.service",
    )
    write_atomic(unit_path, unit, 0o644)
    log(f"wrote {unit_path}")

    for argv in (
        ["systemctl", "--user", "daemon-reload"],
        ["systemctl", "--user", "enable", "yi-omp-agent.service"],
        ["systemctl", "--user", "restart", "yi-omp-agent.service"],
    ):
        status = run_command(argv)
        if status != 0:
            log(f"{' '.join(argv)} failed (exit {status})")
            log("check the service with: journalctl --user -u yi-omp-agent")
            return False
    log("service enabled and started")
    return True


def run_init():
    cfg = Config()
    try:
        cfg.load(cfg.path, required=False)
    except ConfigError as error:
        log(str(error))
        log("continuing with defaults")
        cfg = Config()
        cfg.apply_defaults()

    values = read_ini(bus_config_path(), strict=False)
    scheme = values.get("scheme", "http")
    host = values.get("host", "127.0.0.1")
    port = values.get("port", "9092")
    token = values.get("token", "")

    scheme = read_answer("协议 scheme", scheme)
    host = read_answer("主机 host", host)
    while True:
        raw_port = read_answer("端口 port", port)
        try:
            number = int(raw_port)
        except ValueError:
            number = 0
        if 1 <= number <= 65535:
            port = str(number)
            break
        log("端口必须在 1..65535")

    entered = read_secret("令牌 token", bool(token))
    if entered:
        token = entered

    probe = Bus()
    probe.base = f"{scheme}://{host}:{port}".rstrip("/")
    probe.token = token
    if health_check(probe):
        log("ok")
    else:
        warn = "健康检查失败,继续保存"
        if sys.stdin.isatty():
            if not read_yes_no("仍然保存?", True):
                return 1
        log(warn)

    write_bus_config(scheme, host, port, token)
    log(f"wrote {bus_config_path()}")

    consumer_default = getattr(cfg, "consumer", DEFAULTS["consumer"])
    patterns_default = ",".join(getattr(cfg, "patterns", [DEFAULTS["patterns"]]))
    command_default = getattr(cfg, "command", DEFAULTS["command"])
    args_default = getattr(cfg, "args", DEFAULTS["args"])
    workdir_default = getattr(cfg, "workdir", os.path.expanduser(DEFAULTS["workdir"]))
    timeout_default = str(getattr(cfg, "timeout", DEFAULTS["timeout"]))
    session_default = getattr(cfg, "session", "")

    consumer = read_answer("消费者名称 consumer", consumer_default)
    patterns = read_answer("订阅模式 patterns", patterns_default)
    command = read_answer("omp 命令 command", command_default)
    args = read_answer("命令参数 args", args_default)
    workdir = read_answer("工作目录 workdir", workdir_default)
    while True:
        timeout_text = read_answer("单次超时秒数 timeout", timeout_default)
        try:
            timeout = int(timeout_text)
        except ValueError:
            timeout = 0
        if 5 <= timeout <= 1800:
            break
        log("timeout 必须在 5..1800")

    while True:
        session = read_answer("默认 session(可空) ", session_default)
        if not session or UUID_RE.match(session):
            break
        log("session 必须是小写 UUID")

    write_tool_config(cfg, consumer, patterns, command, args, workdir, timeout,
                      session)
    log(f"wrote {tool_config_path()}")

    if read_yes_no("部署为 systemd user 服务?", False):
        if not deploy_service(cfg):
            return 1
    else:
        log("下一步: systemctl --user enable --now yi-omp-agent")
    return 0


def print_check(cfg, loaded):
    token = "***" if cfg.bus.token else "(none)"
    print(f"url       = {cfg.bus.base}")
    print(f"token     = {token}")
    print(f"consumer  = {cfg.consumer}")
    print(f"types     = {', '.join(cfg.types) if cfg.types else '(none)'}")
    print(f"patterns  = {', '.join(cfg.patterns) if cfg.patterns else '(none)'}")
    command_ok = "ok" if os.access(expand_home(cfg.command), os.X_OK) else "missing"
    print(f"command   = {cfg.command} ({command_ok})")
    print(f"args      = {cfg.args}")
    print(f"workdir   = {cfg.workdir}")
    print(f"timeout   = {cfg.timeout}")
    print(f"max_output= {cfg.max_output}")
    print(f"poll_timeout = {cfg.poll_timeout}")
    print(f"skip_history = {'true' if cfg.skip_history else 'false'}")
    print(f"session   = {cfg.session or '(none)'}")
    print(f"result    = {cfg.result_type}")
    print(f"error     = {cfg.error_type}")
    print(f"source    = {cfg.source}")
    print(f"config    = {cfg.path}{'' if loaded else ' (defaults, missing)'}")


def usage():
    print(
        "yi-omp-agent " + VERSION + " - run oh-my-pi for Yi events and publish the result\n"
        "\n"
        "Usage: yi-omp-agent [options]\n"
        "       yi-omp-agent init\n"
        "\n"
        "Commands:\n"
        "  init                write bus.conf and omp-agent.conf, optionally install a systemd user service\n"
        "\n"
        "Options:\n"
        "  -c, --config PATH   config file (default ~/.config/yi/omp-agent.conf)\n"
        "      --once          process at most one event (1s poll), then exit\n"
        "      --check         print the effective config and exit\n"
        "  -V, --version       print version and exit\n"
        "  -h, --help          print this help and exit\n"
    )


def main(argv):
    command = "run"
    config_path = None
    check = False
    once = False

    index = 1
    while index < len(argv):
        item = argv[index]
        if item in ("-h", "--help"):
            usage()
            return 0
        if item in ("-V", "--version"):
            print("yi-omp-agent " + VERSION)
            return 0
        if item == "--check":
            check = True
        elif item == "--once":
            once = True
        elif item in ("-c", "--config"):
            if index + 1 >= len(argv):
                print("yi-omp-agent: --config needs a value", file=sys.stderr)
                return 2
            config_path = argv[index + 1]
            index += 1
        elif item == "init":
            command = "init"
        elif item.startswith("-"):
            print(f"yi-omp-agent: unknown option {item}", file=sys.stderr)
            return 2
        else:
            print(f"yi-omp-agent: unknown command {item}", file=sys.stderr)
            return 2
        index += 1

    if command == "init":
        return run_init()

    cfg = Config()
    if config_path:
        cfg.path = config_path
    loaded = os.path.exists(cfg.path)
    try:
        cfg.load(cfg.path, required=not (check and not loaded))
    except ConfigError as error:
        log(str(error))
        return 1

    if check:
        print_check(cfg, loaded)
        return 0

    signal.signal(signal.SIGTERM, lambda *_: setattr(main, "stop", True))
    signal.signal(signal.SIGINT, lambda *_: setattr(main, "stop", True))
    signal.signal(signal.SIGPIPE, signal.SIG_IGN)
    main.stop = False

    try:
        created = register(cfg)
        if created:
            drain_history(cfg)
    except Exception as error:  # noqa: BLE001 - startup failure
        log(f"cannot start: {error}")
        return 1

    log(f"{VERSION}, consumer {cfg.consumer} -> {cfg.bus.base}")

    if once:
        try:
            event = consumer_next(cfg, 1)
        except Exception as error:  # noqa: BLE001
            log(str(error))
            return 1
        if event is not None:
            try:
                handle_event(cfg, event)
            except Exception as error:  # noqa: BLE001
                log(f"event failed: {error}")
                nack(cfg, string_field(event, "id"), "handler failed")
        log("stopped")
        return 0

    while not main.stop:
        try:
            event = consumer_next(cfg, cfg.poll_timeout)
        except Exception as error:  # noqa: BLE001 - keep polling
            if main.stop:
                break
            log(f"poll failed: {error}")
            time.sleep(2)
            continue
        if event is None:
            continue
        try:
            handle_event(cfg, event)
        except Exception as error:  # noqa: BLE001
            log(f"event failed: {error}")
            nack(cfg, string_field(event, "id"), "handler failed")

    log("stopped")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))

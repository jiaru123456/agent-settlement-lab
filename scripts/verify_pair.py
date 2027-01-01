"""Disposable end-to-end test against a trusted gateway checkout with a synthetic upstream."""
import argparse
from contextlib import ExitStack, suppress
import http.client
import os
from pathlib import Path
import signal
import socket
import subprocess
import sys
from tempfile import TemporaryDirectory
import time

ROOT = Path(__file__).resolve().parents[1]


def local_ports():
    # Ask the OS for three distinct, unused ports before starting either service.
    with ExitStack() as stack:
        listeners = [stack.enter_context(socket.socket()) for _ in range(3)]
        for listener in listeners:
            listener.bind(("127.0.0.1", 0))
        return [listener.getsockname()[1] for listener in listeners]


def stop(process, grouped=False):
    if grouped:
        # The driver may exit before its temporary server. Wait for the whole group.
        with suppress(ProcessLookupError):
            os.killpg(process.pid, signal.SIGTERM)
            deadline = time.monotonic() + 6
            while time.monotonic() < deadline:
                process.poll()
                os.killpg(process.pid, 0)
                time.sleep(.05)
            os.killpg(process.pid, signal.SIGKILL)
    elif process.poll() is None:
        process.terminate()
        try:
            process.wait(timeout=6)
        except subprocess.TimeoutExpired:
            process.kill()
    process.wait()


def run_check(cmd, env, timeout=240):
    grouped = os.name == "posix"
    process = subprocess.Popen(cmd, cwd=ROOT, env=env, start_new_session=grouped)
    try:
        code = process.wait(timeout=timeout)
        if code:
            raise subprocess.CalledProcessError(code, cmd)
    except BaseException:
        stop(process, grouped)
        raise


def ready(process, port):
    for _ in range(120):
        if process.poll() is not None:
            raise RuntimeError(f"Local process exited before readiness on {port}")
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=1)
        try:
            conn.request("GET", "/healthz")
            if conn.getresponse().status == 200:
                return
        except OSError:
            pass
        finally:
            conn.close()
        time.sleep(.1)
    raise TimeoutError(f"Local service not ready on {port}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path, help="trusted Agent Stream Gateway checkout")
    args = parser.parse_args()
    gateway = args.gateway.resolve(strict=True)
    if not (gateway / "src/server.ts").is_file():
        parser.error("Missing gateway source")
    env = {k: v for k, v in os.environ.items() if k in {
        "PATH", "HOME", "LANG", "LC_ALL", "TMPDIR", "SYSTEMROOT", "CHROME_BIN",
        "NODE_PATH", "RL_SCREENSHOTS", "PLAYWRIGHT_BROWSERS_PATH"}}
    api, admin, app = local_ports()
    env.update(RL_GATEWAY_PORT=str(api), RL_GATEWAY_ADMIN_PORT=str(admin), RL_PORT=str(app),
               RL_AGENT="fixture", RL_BIND="127.0.0.1", PYTHON=sys.executable)
    python = [sys.executable, "-B"]
    with TemporaryDirectory(prefix="settlement-check-") as temp:
        env["RL_DB"] = str(Path(temp) / "test.sqlite3")
        env["TMPDIR"] = temp
        children = []
        try:
            for cmd, port in [
                (["node", "scripts/gateway-fixture.mjs", str(gateway)], admin),
                (python + ["server.py"], app),
            ]:
                server = subprocess.Popen(cmd, cwd=ROOT, env=env)
                children.append(server)
                ready(server, port)
            for cmd in [
                python + ["scripts/check_pair.py"],
                python + ["scripts/eval_agent.py", "--fixture"],
                python + ["scripts/eval_intents.py", "--fixture"],
                ["node", "scripts/ui_smoke.cjs", "--fixture"],
            ]:
                if any(p.poll() is not None for p in children):
                    raise RuntimeError("Lost a service during verification")
                run_check(cmd, env)
        finally:
            for p in reversed(children):
                stop(p)


if __name__ == "__main__":
    main()

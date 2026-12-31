"""Start a local fixture gateway and the financial workbench in the foreground."""
import argparse
import os
from pathlib import Path
import subprocess
import sys
from time import monotonic, sleep

ROOT = Path(__file__).resolve().parents[1]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path, help="trusted Agent Stream Gateway checkout")
    args = parser.parse_args()
    checkout = args.gateway.resolve()
    if not (checkout/"src/server.ts").is_file():
        parser.error("请指定已安装依赖的 Agent Stream Gateway 源码目录")
    if not (ROOT/"web/dist/index.html").exists():
        parser.error("请先构建本机前端")
    app_env = dict(os.environ, RL_AGENT="fixture", RL_BIND="127.0.0.1")
    # Pass no account credentials or real upstream keys to the fixture.
    env = {k: v for k, v in os.environ.items()
           if k in {"PATH", "HOME", "SYSTEMROOT", "RL_GATEWAY_PORT", "RL_GATEWAY_ADMIN_PORT"}}
    for key in ("RL_GATEWAY_KEY", "RL_GATEWAY_MODEL", "NEW_API_KEY", "SB_ADMIN_KEY", "SB_GATEWAY_KEY"):
        app_env.pop(key, None)
    children = []
    try:
        gw = subprocess.Popen(["node", "scripts/gateway-fixture.mjs", str(checkout)],
                              cwd=ROOT, env=env)
        children.append(gw)
        # Allow common load/port errors to surface before serving the workbench.
        start = monotonic()
        while monotonic() - start < 1.5:
            if gw.poll() is not None:
                return 1
            sleep(.1)
        app = subprocess.Popen([sys.executable, "-B", "server.py"], cwd=ROOT, env=app_env)
        children.append(app)
        while all(p.poll() is None for p in children):
            sleep(.3)
        return 1
    except KeyboardInterrupt:
        return 0
    finally:
        for p in reversed(children):
            if p.poll() is None:
                p.terminate()
                try:
                    p.wait(timeout=6)
                except subprocess.TimeoutExpired:
                    p.kill()
                    p.wait()


if __name__ == "__main__":
    sys.exit(main())

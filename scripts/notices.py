"""Collect licenses of libraries bundled into the browser builds."""
from pathlib import Path
import json

root = Path(__file__).resolve().parents[1]
modules = root / "web/node_modules"
paths = [modules / name for name in ["react", "react-dom", "lucide-react"]]
paths.append((modules/"react-dom").resolve().parent / "scheduler")
version = json.loads((root/"web/package.json").read_text())["version"]
parts = [f"Agent Settlement Lab v{version} · Third-party notices for bundled web assets"]
for path in paths:
    package = json.loads((path/"package.json").read_text())
    parts.extend([f'{package["name"]} {package["version"]}', (path/"LICENSE").read_text().strip()])
vite = (modules/"vite/LICENSE.md").read_text().split("# Licenses of bundled dependencies")[0]
parts.extend(["Vite (build tool)", vite.strip()])
out = "\n\n".join(parts) + "\n"
(root/"THIRD-PARTY-NOTICES.txt").write_text(out)
for filename in ["dist", "preview"]:
    html = root/"web"/filename/"index.html"
    if html.exists() and parts[0] not in html.read_text():
        html.write_text(html.read_text().replace("</html>", "<!--\n"+out.replace("--", "—")+"-->\n</html>"))

FROM node:24-bookworm-slim AS ui
WORKDIR /app/web
COPY THIRD-PARTY-NOTICES.txt /app/
RUN npm install -g pnpm@11.25.0
COPY web/package.json web/pnpm-lock.yaml web/pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile --ignore-scripts
COPY web/ ./
RUN pnpm build

FROM python:3.12-slim AS runtime
WORKDIR /app
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 RL_BIND=0.0.0.0 RL_AUTH=required
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt && mkdir /app/data && chown 10001:10001 /app/data
COPY agent.py server.py runtime.py THIRD-PARTY-NOTICES.txt ./
COPY lab/ ./lab/
COPY samples/ ./samples/
COPY scripts/ ./scripts/
COPY --from=ui /app/web/dist/ ./web/dist/

FROM runtime AS projection
COPY requirements-postgres.txt ./
RUN pip install --no-cache-dir -r requirements-postgres.txt
USER 10001:10001
CMD ["python", "-m", "scripts.project_book"]

FROM runtime AS app
USER 10001:10001
EXPOSE 8765
HEALTHCHECK --interval=20s --timeout=4s --retries=3 CMD ["python", "-c", "from urllib.request import urlopen;urlopen('http://127.0.0.1:8765/healthz',timeout=3).read()"]
CMD ["python", "server.py"]

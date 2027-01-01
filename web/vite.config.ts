import { defineConfig } from "vite";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { viteSingleFile } from "vite-plugin-singlefile";

export default defineConfig(({ mode }) => {
  const preview = mode === "offline";
  const noticesFile = new URL("../THIRD-PARTY-NOTICES.txt", import.meta.url);
  const notice = readFileSync(noticesFile, "utf8").replaceAll("--", "—");
  return {
    base: "./",
    plugins: [
      ...(preview ? [viteSingleFile()] : []),
      {
        name: "include-third-party-notices",
        apply: "build",
        // Check emitted modules, including transitive dependencies, before inlining.
        renderChunk(_code, chunk) {
          const checked = new Set<string>();
          for (const id of Object.keys(chunk.modules)) {
            const path = id.replaceAll("\\", "/");
            const pos = path.lastIndexOf("/node_modules/");
            if (pos < 0 || path.startsWith("\0")) continue;
            const base = path.slice(0, pos + "/node_modules/".length);
            const parts = path.slice(base.length).split("/");
            const dir =
              base + parts.slice(0, parts[0].startsWith("@") ? 2 : 1).join("/");
            if (checked.has(dir)) continue;
            checked.add(dir);
            const pkg = JSON.parse(readFileSync(dir + "/package.json", "utf8"));
            const label = pkg.name + " " + pkg.version;
            if (!notice.includes("\n" + label + "\n")) {
              this.error(
                "Missing browser license notice for " +
                  label +
                  ". Review scripts/notices.py and regenerate the notices.",
              );
            }
          }
          return null;
        },
        transformIndexHtml: {
          order: "post",
          handler(html) {
            if (preview) {
              const policy =
                "default-src 'none'; connect-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'";
              if (!html.includes("<head>"))
                throw new Error("Missing offline document head");
              html = html.replace(
                "<head>",
                '<head>\n    <meta http-equiv="Content-Security-Policy" content="' +
                  policy +
                  '">',
              );
            }
            return html.replace(
              "</html>",
              () => "<!--\n" + notice + "-->\n</html>",
            );
          },
        },
      },
    ],
    resolve: {
      alias: preview
        ? [
            {
              find: /^\.\/api$/,
              replacement: fileURLToPath(
                new URL("./offline.ts", import.meta.url),
              ),
            },
          ]
        : [],
    },
    build: {
      modulePreload: false,
      outDir: preview ? "preview" : "dist",
      sourcemap: false,
    },
    server: {
      host: "127.0.0.1",
      proxy: {
        "/api": { target: "http://127.0.0.1:8765", changeOrigin: false },
      },
    },
  };
});

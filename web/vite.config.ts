import { defineConfig } from "vite";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { viteSingleFile } from "vite-plugin-singlefile";

export default defineConfig(({ mode }) => {
  const preview = mode === "offline";
  return {
    base: "./",
    plugins: [
      ...(preview ? [viteSingleFile()] : []),
      {
        name: "include-third-party-notices",
        apply: "build",
        transformIndexHtml: {
          order: "post",
          handler(html) {
            const file = new URL("../THIRD-PARTY-NOTICES.txt", import.meta.url);
            const notice = readFileSync(file, "utf8").replaceAll("--", "—");
            return html.replace("</html>", () => "<!--\n" + notice + "-->\n</html>");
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
    build: { modulePreload: false, outDir: preview ? "preview" : "dist", sourcemap: false },
    server: {
      host: "127.0.0.1",
      proxy: {
        "/api": { target: "http://127.0.0.1:8765", changeOrigin: false },
      },
    },
  };
});

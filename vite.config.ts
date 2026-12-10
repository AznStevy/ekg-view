import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

const root = dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  // Must match the GitHub Pages project path: https://<user>.github.io/ekg-view/
  base: "/ekg-view/",
  build: {
    rollupOptions: {
      input: {
        main: resolve(root, "index.html"),
        model: resolve(root, "model.html"),
      },
    },
  },
  server: {
    port: 5174,
    proxy: {
      // PhysioNet has no browser CORS — proxy API + WFDB files in local/dev.
      "/physionet": {
        target: "https://physionet.org",
        changeOrigin: true,
        secure: true,
        rewrite: (path) => path.replace(/^\/physionet/, ""),
      },
    },
  },
  preview: {
    port: 4173,
    proxy: {
      "/physionet": {
        target: "https://physionet.org",
        changeOrigin: true,
        secure: true,
        rewrite: (path) => path.replace(/^\/physionet/, ""),
      },
    },
  },
});

import { defineConfig } from "vite-plus";

export default defineConfig({
  lint: {
    rules: {
      "no-control-regex": "off",
    },
  },
  pack: {
    entry: ["src/main.ts", "src/range-worker.ts"],
    fixedExtension: false,
  },
});

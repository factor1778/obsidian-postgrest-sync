// ESLint with the official Obsidian plugin guidelines
// (eslint-plugin-obsidianmd — the same rule set the Community directory's
// automated review runs). Iterate until clean before each release:
//   npm run lint
import { defineConfig, globalIgnores } from "eslint/config";
import obsidianmd from "eslint-plugin-obsidianmd";

export default defineConfig([
  // Build output and Node-side scripts are not plugin runtime code.
  globalIgnores(["node_modules", "main.js", "esbuild.config.mjs", "scripts/**"]),
  ...obsidianmd.configs.recommended,
  {
    languageOptions: {
      parserOptions: {
        projectService: {
          allowDefaultProject: ["eslint.config.*"],
        },
      },
    },
  },
]);
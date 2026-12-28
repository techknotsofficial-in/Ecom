import { defineConfig } from "vite";
import react from "@vitejs/plugin-react-swc";
import path from "path";
import { componentTagger } from "lovable-tagger";
import { assertFrontendStagingEnv } from "./scripts/preflight-staging.mjs";

// https://vitejs.dev/config/
export default defineConfig(({ mode }) => {
  if (mode === "staging") {
    assertFrontendStagingEnv(path.resolve(__dirname, ".env.staging"));
  }

  return {
    server: {
      host: "::",
      port: 8080,
      hmr: {
        overlay: false,
      },
    },
    plugins: [react(), mode === "development" && componentTagger()].filter(Boolean),
    resolve: {
      alias: {
        "@": path.resolve(__dirname, "./src"),
      },
    },
  };
});

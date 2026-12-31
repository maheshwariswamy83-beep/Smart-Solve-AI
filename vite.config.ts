import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { handleApiRequest } from "./apiHandler.mjs";

function localAiMiddlewarePlugin() {
  return {
    name: "smart-solve-local-ai-api",
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        if (req.url && req.url.startsWith("/api/")) {
          const handled = await handleApiRequest(req, res);
          if (handled) return;
        }
        next();
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), localAiMiddlewarePlugin()],
  server: {
    port: 5173,
    host: true,
  },
});

import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// The window without the app around it: the same renderer in a browser, on a
// scripted organisation instead of real agents. For looking at the interface.
//   npm run ui:harness  →  http://localhost:1431/harness.html
export default defineConfig({
  root: resolve(__dirname, "src/renderer"),
  plugins: [react()],
  server: { port: 1431, strictPort: true, open: false },
});

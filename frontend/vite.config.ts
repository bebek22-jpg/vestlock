import { fileURLToPath } from "node:url";

import { defineConfig } from "vite";
import { nodePolyfills } from "vite-plugin-node-polyfills";

// The provider key is supplied by whoever runs the frontend (see
// .env.example). envPrefix lets the documented variable names —
// DEMETER_API_KEY / BLOCKFROST_API_KEY — reach import.meta.env without a
// VITE_ rename, matching the off-chain component's .env.example.
const shim = (name: string) =>
  fileURLToPath(
    new URL(
      `./node_modules/vite-plugin-node-polyfills/shims/${name}/dist/index.js`,
      import.meta.url,
    ),
  );

export default defineConfig({
  // Mesh's core-cst imports node:crypto (pbkdf2Sync) — polyfill Node builtins
  // for the browser bundle.
  plugins: [nodePolyfills()],
  resolve: {
    // vestlock-off-chain is a file: dependency (symlink); without dedupe its
    // Mesh imports resolve under ../off-chain/node_modules, where the
    // polyfill shims cannot be resolved by name. Dedupe pins every Mesh
    // package to this component's copies.
    dedupe: [
      "@contracts-library/meshjs",
      "@meshsdk/common",
      "@meshsdk/core",
      "@meshsdk/core-cst",
      "@meshsdk/provider",
      "@meshsdk/transaction",
      "@meshsdk/wallet",
    ],
    alias: [
      {
        find: /^vite-plugin-node-polyfills\/shims\/buffer$/,
        replacement: shim("buffer"),
      },
      {
        find: /^vite-plugin-node-polyfills\/shims\/global$/,
        replacement: shim("global"),
      },
      {
        find: /^vite-plugin-node-polyfills\/shims\/process$/,
        replacement: shim("process"),
      },
    ],
  },
  envPrefix: ["VITE_", "DEMETER_", "BLOCKFROST_"],
  define: {
    // Some Mesh transitive deps reference Node's `global`.
    global: "globalThis",
  },
  server: {
    port: 5173,
  },
});

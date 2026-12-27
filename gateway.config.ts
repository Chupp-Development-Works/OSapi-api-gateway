import { defineConfig } from "./src/config.ts";

// Only what is listed here can reach home. Everything else is a 404.
//   "/api/posts"      exact path
//   "/api/posts/:id"  one path segment
//   "/api/files/*"    everything below /api/files/
export default defineConfig({
  timeoutMs: 10_000,
  routes: [
    { path: "/api/posts", methods: ["GET", "POST"] },
  ],
});

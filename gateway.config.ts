import { defineConfig } from "./src/config.ts";

// Only what is listed here can reach home. Everything else is a 404.
//
// Paths
//   "/api/posts"      exact path
//   "/api/posts/:id"  one path segment
//   "/api/files/*"    everything below /api/files/
//
// Access
//   "private"  an allowed IP or a service key (the default)
//   "key"      always a service key
//   "public"   anyone on the internet
export default defineConfig({
  timeoutMs: 10_000,
  routes: [
    // The guestbook page runs in visitors' browsers, so it cannot hold a key.
    { path: "/api/posts", methods: ["GET", "POST"], access: "public" },
  ],
});

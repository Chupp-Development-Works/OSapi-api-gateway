import { defineConfig } from "./src/config.ts";

// The routes to start with. Only what is listed can reach home. Everything else is a 404.
//
// Once you change a route in the manager, the ones saved there are used and this list
// no longer has any effect.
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

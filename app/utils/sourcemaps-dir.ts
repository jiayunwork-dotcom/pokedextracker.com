// The Go binary embeds the build in internal/webapp/dist (see the
// //go:embed in internal/webapp/webapp.go). Source maps only help Sentry
// resolve stack traces, they are never part of the site, so the build writes
// them alongside dist in this directory instead. The Dockerfile exports it as
// its own build stage for the deploy script to upload, and .gitignore keeps it
// out of the checkout. It lives in its own module so both the Vite config (a
// .mts file) and the build regression test can import it.
export const sourcemapsDir = "sourcemaps";

#!/usr/bin/env node
/**
 * The executable entry point. Static imports are all loaded before any module
 * body runs, so the SQLite warning filter has to be in place before cli.js is
 * loaded at all. That is why the CLI is imported dynamically here.
 */
import "./quietWarnings.js";

await import("./cli.js");

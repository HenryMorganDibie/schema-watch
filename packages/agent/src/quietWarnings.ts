/**
 * Node prints "SQLite is an experimental feature" the first time node:sqlite is
 * loaded. It is accurate but alarming on a tool's first run, and nothing the
 * user can act on. Only that one warning is dropped; every other warning passes
 * through untouched. This module must be imported before anything that loads
 * node:sqlite.
 */
const original = process.emitWarning.bind(process);

process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
  const first = rest[0];
  const type = typeof first === "string" ? first : (first as { type?: string } | undefined)?.type;
  const text = typeof warning === "string" ? warning : warning?.message ?? "";
  if (type === "ExperimentalWarning" && /sqlite/i.test(text)) return;
  return (original as (...args: unknown[]) => void)(warning, ...rest);
}) as typeof process.emitWarning;

export {};

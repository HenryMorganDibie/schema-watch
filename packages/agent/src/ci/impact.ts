import type { ConfidenceBand, ConsumerHit, EndpointImpact, ImpactReport, RepoImpact } from "@schema-watch/core";

const BAND_ICON: Record<ConfidenceBand, string> = { high: "🔴", medium: "🟠", low: "⚪" };
const SEVERITY_ICON = { BREAKING: "🔴", WARNING: "🟡", INFO: "🟢" } as const;

const shortSha = (sha?: string) => (sha ? sha.slice(0, 7) : undefined);
const base = (file: string) => file.split("/").pop() ?? file;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function ageText(iso: string, now: Date): string {
  const days = Math.floor((now.getTime() - Date.parse(iso)) / 86_400_000);
  return days <= 0 ? "today" : days === 1 ? "1 day ago" : `${days} days ago`;
}

/** What the file does with the changed fields, in words a reviewer can act on. */
function fieldNotes(hit: ConsumerHit): string[] {
  const notes: string[] = [];
  const quote = (names: string[]) => names.map((n) => `\`${n}\``).join(", ");

  const read = hit.fields.filter((f) => f.role === "present-means-affected" && f.status === "mentioned").map((f) => f.name);
  if (read.length > 0) notes.push(`reads ${quote(read)}`);

  const missing = hit.fields.filter((f) => f.role === "absent-means-affected" && f.status === "not-found").map((f) => f.name);
  if (missing.length > 0) notes.push(`no sign it sends ${quote(missing)}`);

  const already = hit.fields.filter((f) => f.role === "absent-means-affected" && f.status === "mentioned").map((f) => f.name);
  if (already.length > 0) notes.push(`already mentions ${quote(already)}`);

  const present = hit.fields.filter((f) => f.role === "present-means-affected");
  if (read.length === 0 && present.length > 0 && present.every((f) => f.status === "not-found")) notes.push("changed field not seen here");
  return notes;
}

/** `src/components/UserCard.tsx`, how it connects, and what it reads: one line a reviewer can act on. */
function describeHit(hit: ConsumerHit): string {
  const where = hit.via === "direct" ? `${hit.file}:${hit.line}` : hit.file;
  const parts: string[] = [];
  if (hit.via === "indirect") {
    parts.push(`via ${hit.chain.map(base).join(" > ")}`);
  } else {
    parts.push(hit.reference.kind === "call" ? `${hit.reference.method ?? "request"} call` : "path reference");
  }
  parts.push(...fieldNotes(hit));
  return `${where}  (${parts.join("; ")})`;
}

function scopeLine(report: ImpactReport): string {
  const { repositories, repositoriesAffected, filesAffected, highConfidenceFiles } = report.summary;
  if (repositories === 0) return "No repository indexes were supplied.";
  if (repositoriesAffected === 0) return `No known consumers across ${plural(repositories, "indexed repository", "indexed repositories")}.`;
  const high = highConfidenceFiles > 0 ? `, ${highConfidenceFiles} with high confidence` : "";
  return `${repositoriesAffected} of ${plural(repositories, "indexed repository", "indexed repositories")} affected, ${plural(filesAffected, "file")}${high}.`;
}

// ---------------------------------------------------------------------------
// Console
// ---------------------------------------------------------------------------

export function renderImpactConsole(report: ImpactReport, now: Date = new Date()): string {
  const lines: string[] = ["", `Cross-repository impact: ${scopeLine(report)}`];

  for (const endpoint of report.endpoints) {
    lines.push("", `${endpoint.severity}  ${endpoint.method} ${endpoint.pathPattern} (${endpoint.target})`);
    if (endpoint.repos.length === 0) {
      lines.push(`    no references found in ${plural(report.summary.repositories, "indexed repository", "indexed repositories")}`);
      continue;
    }
    for (const repo of endpoint.repos) {
      lines.push(`    ${repo.repo}: ${plural(repo.filesAffected, "file")}, ${repo.band} confidence (${repo.maxScore})${repo.stale ? ", index is stale" : ""}`);
      for (const hit of repo.hits.slice(0, 5)) lines.push(`        ${describeHit(hit)}`);
      const more = repo.filesAffected - Math.min(5, repo.hits.length);
      if (more > 0) lines.push(`        ...and ${more} more`);
    }
  }

  if (report.indexed.length > 0) {
    lines.push("", "Indexes used:");
    for (const i of report.indexed) {
      const sha = shortSha(i.commit);
      lines.push(`    ${i.repo}${sha ? ` @ ${sha}` : ""}, indexed ${ageText(i.generatedAt, now)}, ${plural(i.files, "file")}, ${plural(i.references, "reference")}`);
    }
  }
  for (const warning of report.warnings) lines.push("", `warning: ${warning}`);
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Markdown (PR comment)
// ---------------------------------------------------------------------------

const cell = (text: string) => text.replace(/\|/g, "\\|");

function strongestEvidence(repo: RepoImpact): string {
  const top = repo.hits[0];
  if (!top) return "";
  const how = top.via === "direct" ? `${top.reference.method ?? "calls"} ${top.reference.pathTemplate}` : `via ${top.chain.map(base).join(" > ")}`;
  const notes = fieldNotes(top).filter((n) => n !== "changed field not seen here");
  return `\`${top.file}\` (${[how, ...notes].join("; ")})`;
}

function renderEndpoint(endpoint: EndpointImpact): string[] {
  const lines: string[] = [];
  const count = endpoint.repos.length;
  lines.push(`#### ${SEVERITY_ICON[endpoint.severity]} \`${endpoint.method} ${endpoint.pathPattern}\``);
  lines.push("");

  if (count === 0) {
    lines.push("No references found in the indexed repositories. Absence is only as reliable as the indexes: see the list below.");
    return lines;
  }

  lines.push("| Repository | Files | Confidence | Strongest evidence |");
  lines.push("|---|---:|---|---|");
  for (const repo of endpoint.repos) {
    const flag = repo.stale ? " (stale index)" : "";
    lines.push(`| ${cell(repo.repo)}${flag} | ${repo.filesAffected} | ${BAND_ICON[repo.band]} ${repo.band} (${repo.maxScore}) | ${strongestEvidence(repo)} |`);
  }

  for (const repo of endpoint.repos) {
    lines.push("", `<details><summary>${cell(repo.repo)}: ${plural(repo.filesAffected, "file")}</summary>`, "");
    for (const hit of repo.hits) {
      const where = hit.via === "direct" ? `${hit.file}:${hit.line}` : hit.file;
      const how = hit.via === "indirect" ? ` via \`${hit.chain.map(base).join(" > ")}\`` : "";
      lines.push(`- ${BAND_ICON[hit.band]} \`${where}\`${how}`);
      for (const reason of hit.reasons) lines.push(`  - ${reason}`);
    }
    if (repo.truncated > 0) lines.push(`- ...and ${repo.truncated} more not shown`);
    lines.push("", "</details>");
  }
  return lines;
}

export function renderImpactMarkdown(report: ImpactReport, now: Date = new Date()): string {
  const lines: string[] = [`### 🌐 Cross-repository impact`, "", scopeLine(report), ""];

  for (const endpoint of report.endpoints) {
    lines.push(...renderEndpoint(endpoint), "");
  }

  if (report.indexed.length > 0) {
    lines.push("<sub>Indexes: " + report.indexed
      .map((i) => `${i.repo}${i.commit ? ` @ ${shortSha(i.commit)}` : ""} (${ageText(i.generatedAt, now)}${i.stale ? ", stale" : ""})`)
      .join("; ") + "</sub>", "");
  }
  for (const warning of report.warnings) lines.push(`> ⚠️ ${warning}`, "");

  lines.push("<sub>Impact comes from static analysis of route strings and imports. It finds likely consumers, ranked by evidence; it cannot see calls built entirely at runtime.</sub>");
  return lines.join("\n");
}

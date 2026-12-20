import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

export type AiSeverity = "critical" | "high" | "medium" | "low";
export interface AiFinding {
  ruleId: string; title: string; severity: AiSeverity; confidence: "high" | "medium";
  file: string; line: number; evidence: string; description: string; recommendation: string;
}
export interface AiAuditReport {
  target: string; scannedFiles: number; aiRelatedFiles: number; skippedLargeFiles: number;
  truncated: boolean; findings: AiFinding[]; riskScore: number;
  riskLevel: "none" | "low" | "medium" | "high" | "critical"; generatedAt: string;
}
const EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".go", ".java", ".cs", ".rb", ".php", ".rs"]);
const IGNORED = new Set([".git", ".next", ".turbo", ".venv", "venv", "node_modules", "dist", "build", "coverage", "vendor", "target", "out", ".schema-watch"]);
const AI_SIGNAL = /\b(?:openai|anthropic|bedrock|vertexai|generativemodel|ChatOpenAI|ChatAnthropic|AzureOpenAI|generateText|streamText|generateObject|streamObject|llm|chatCompletion|chat\.completions|messages\.create|model\.invoke|langchain|llamaindex|ollama|genai)\b/i;
const RULES = [
  { id:"SW-AI-001", title:"Untrusted data may be interpolated into a privileged prompt", severity:"high", confidence:"medium",
    description:"User-controlled input appears close to a system or developer prompt construction site. Prompt text is not an authorization boundary.",
    recommendation:"Keep system instructions static. Pass user and retrieved content as separately labelled untrusted data; enforce permissions in application code.",
    pattern:/(?:role\s*:\s*["'](?:system|developer)["']|(?:system|developer)\s*:\s*["'])[\s\S]{0,700}(?:\$\{\s*(?:user|input|query|message|content)|\+\s*(?:userInput|user_input|req\.body|request\.body|userMessage|query))/i, ai:true },
  { id:"SW-AI-002", title:"Model-integrated code also invokes a shell or dynamic code executor", severity:"critical", confidence:"medium",
    description:"A file containing an AI integration also contains a shell or dynamic code execution primitive. Review whether model-controlled values can reach it.",
    recommendation:"Avoid general-purpose shell tools. Use narrowly scoped functions, strict argument schemas, allowlists and execution-time authorization; isolate any required execution.",
    pattern:/\b(?:eval\s*\(|new\s+Function\s*\(|exec(?:Sync)?\s*\(|spawn(?:Sync)?\s*\(|child_process)\b/i, ai:true },
  { id:"SW-AI-003", title:"Wildcard or unrestricted tool permissions detected", severity:"high", confidence:"high",
    description:"A wildcard permission or shell-enabled configuration appears in a file with an AI integration.",
    recommendation:"Replace wildcard access with per-tool, per-resource allowlists and read-only defaults. Require explicit approval for destructive or externally visible actions.",
    pattern:/(?:allowedTools|permissions|toolsAllowlist)\s*:\s*\[\s*["']\*["']|shell\s*:\s*true/i, ai:true },
  { id:"SW-AI-004", title:"Prompt, message or model response may be written to application logs", severity:"medium", confidence:"medium",
    description:"A logging call references prompt, message, completion or response data in an AI-related file.",
    recommendation:"Log request IDs, model identifiers, token counts and policy decisions instead of raw prompts or completions. Redact sensitive data and set retention limits.",
    pattern:/(?:console\.(?:log|info|debug|warn)|(?:logger|log)\.(?:info|debug|warn|log))\s*\([\s\S]{0,220}\b(?:prompt|messages|completion|response|userInput|user_input)\b/i, ai:true },
  { id:"SW-AI-005", title:"Possible hard-coded AI provider credential", severity:"critical", confidence:"high",
    description:"A provider-style secret or a long literal assigned to an AI API key variable appears in source.",
    recommendation:"Revoke exposed credentials, rotate them, and load secrets from a secret manager or environment at runtime. Never commit live credentials.",
    pattern:/(?:sk-[A-Za-z0-9_-]{20,}|(?:OPENAI|ANTHROPIC|AZURE_OPENAI|GOOGLE|GEMINI)[A-Z0-9_]*API_KEY\s*[:=]\s*["'][^"']{12,}["'])/i, ai:false },
  { id:"SW-AI-006", title:"Model output may reach an unsafe HTML rendering sink", severity:"high", confidence:"medium",
    description:"An AI integration file writes content into innerHTML or dangerouslySetInnerHTML.",
    recommendation:"Render model output as text by default. If rich HTML is required, sanitize with a maintained allowlist-based sanitizer and use a restrictive Content Security Policy.",
    pattern:/\b(?:dangerouslySetInnerHTML|innerHTML\s*=)/i, ai:true },
  { id:"SW-AI-007", title:"Retrieved content and model prompt construction share a code path", severity:"medium", confidence:"medium",
    description:"A retrieval or vector-search operation appears in the same file as prompt construction. Retrieved documents should be treated as untrusted input.",
    recommendation:"Preserve provenance for retrieved content, separate it from trusted instructions, constrain retrieval scope, and validate every tool action independently of model output.",
    pattern:/\b(?:similaritySearch|vectorStore|retriever|asRetriever|queryEngine|retrieveDocuments)\b/i, ai:true },
] as const;

function redact(value: string): string {
  return value.replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, "[REDACTED_SECRET]")
    .replace(/((?:api[_-]?key|token|secret)\s*[:=]\s*["'])[^"']{8,}(["'])/gi, "$1[REDACTED]$2");
}
function inventory(root: string) {
  const files: string[] = []; let skippedLargeFiles = 0; let truncated = false;
  const visit = (dir: string): void => {
    if (files.length >= 10000) { truncated = true; return; }
    for (const entry of readdirSync(dir, {withFileTypes:true})) {
      if (files.length >= 10000) { truncated = true; return; }
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { if (!IGNORED.has(entry.name)) visit(full); }
      else if (entry.isFile() && EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
        if (statSync(full).size > 1_000_000) skippedLargeFiles++; else files.push(full);
      }
    }
  };
  visit(root); return {files,skippedLargeFiles,truncated};
}
function lineAt(source: string, index: number): number { return source.slice(0,index).split("\n").length; }
function evidenceAt(source: string, index: number): string {
  const start = source.lastIndexOf("\n",index)+1; const end = source.indexOf("\n",index);
  return redact(source.slice(start,end < 0 ? undefined : end).trim()).slice(0,180);
}
export function auditAiProject(directory = "."): AiAuditReport {
  const target = path.resolve(directory);
  if (!statSync(target).isDirectory()) throw new Error("AI audit target is not a directory: " + target);
  const files = inventory(target); const findings: AiFinding[] = []; let aiRelatedFiles = 0;
  for (const file of files.files) {
    let source: string; try { source = readFileSync(file,"utf8"); } catch { continue; }
    const isAi = AI_SIGNAL.test(source); if (isAi) aiRelatedFiles++;
    for (const rule of RULES) {
      if (rule.ai && !isAi) continue;
      const match = rule.pattern.exec(source); if (!match || match.index === undefined) continue;
      findings.push({ruleId:rule.id,title:rule.title,severity:rule.severity,confidence:rule.confidence,
        file:path.relative(target,file).split(path.sep).join("/"),line:lineAt(source,match.index),
        evidence:evidenceAt(source,match.index),description:rule.description,recommendation:rule.recommendation});
    }
  }
  const weights: Record<AiSeverity,number> = {critical:25,high:18,medium:10,low:4};
  const riskScore = Math.min(100,findings.reduce((sum,f)=>sum+weights[f.severity],0));
  const riskLevel = findings.some(f=>f.severity==="critical") ? "critical" : findings.some(f=>f.severity==="high") || riskScore>=45 ? "high" : findings.some(f=>f.severity==="medium") || riskScore>=20 ? "medium" : riskScore>0 ? "low" : "none";
  const order: Record<AiSeverity,number> = {critical:0,high:1,medium:2,low:3};
  findings.sort((a,b)=>order[a.severity]-order[b.severity] || a.file.localeCompare(b.file) || a.line-b.line);
  return {target,scannedFiles:files.files.length,aiRelatedFiles,skippedLargeFiles:files.skippedLargeFiles,truncated:files.truncated,
    findings,riskScore,riskLevel,generatedAt:new Date().toISOString()};
}
export function renderAiAuditSarif(report: AiAuditReport): string {
  const rules = [...new Set(report.findings.map(f=>f.ruleId))].map(id=>{
    const f=report.findings.find(item=>item.ruleId===id)!;
    return {id,shortDescription:{text:f.title},fullDescription:{text:f.description},help:{text:f.recommendation},properties:{tags:["security","ai","schema-watch"]}};
  });
  return JSON.stringify({$schema:"https://json.schemastore.org/sarif-2.1.0.json",version:"2.1.0",runs:[{
    tool:{driver:{name:"Schema Watch AI Security Audit",informationUri:"https://github.com/HenryMorganDibie/schema-watch",rules}},
    results:report.findings.map(f=>({ruleId:f.ruleId,level:f.severity==="critical"||f.severity==="high"?"error":f.severity==="medium"?"warning":"note",
      message:{text:f.title+": "+f.description+" Remediation: "+f.recommendation},
      locations:[{physicalLocation:{artifactLocation:{uri:f.file},region:{startLine:f.line}}}],
      partialFingerprints:{schemaWatchAiFinding:f.ruleId+":"+f.file+":"+f.line}}))
  }]},null,2);
}

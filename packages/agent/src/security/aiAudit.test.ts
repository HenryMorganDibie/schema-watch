import assert from "node:assert/strict";
import {mkdtempSync,mkdirSync,rmSync,writeFileSync} from "node:fs";
import os from "node:os";
import path from "node:path";
import {test} from "node:test";
import {auditAiProject,renderAiAuditSarif} from "./aiAudit.js";
function fixture(files:Record<string,string>):string {
  const root=mkdtempSync(path.join(os.tmpdir(),"schema-watch-ai-"));
  for(const [name,content] of Object.entries(files)){const file=path.join(root,name);mkdirSync(path.dirname(file),{recursive:true});writeFileSync(file,content);}
  return root;
}
test("finds unsafe prompt interpolation and shell execution near an AI integration",()=>{
  const root=fixture({"src/assistant.ts":'import OpenAI from "openai";\nconst prompt = { role: "system", content: "Hello " + userInput };\nexec(modelOutput);'});
  try {const r=auditAiProject(root);assert.ok(r.findings.some(f=>f.ruleId==="SW-AI-001"));assert.ok(r.findings.some(f=>f.ruleId==="SW-AI-002"));assert.equal(r.aiRelatedFiles,1);assert.equal(r.riskLevel,"critical");}
  finally {rmSync(root,{recursive:true,force:true});}
});
test("finds wildcard permissions and skips dependency directories",()=>{
  const root=fixture({"src/agent.ts":'import { generateText } from "ai";\nconst config = { allowedTools: ["*"] };',"node_modules/x/index.js":'import OpenAI from "openai"; exec(x);'});
  try {const r=auditAiProject(root);assert.equal(r.scannedFiles,1);assert.ok(r.findings.some(f=>f.ruleId==="SW-AI-003"));assert.ok(!r.findings.some(f=>f.file.includes("node_modules")));}
  finally {rmSync(root,{recursive:true,force:true});}
});
test("redacts credentials in evidence and emits valid SARIF",()=>{
  const secret="sk-"+"A".repeat(32);const root=fixture({"src/client.ts":'const OPENAI_API_KEY = "'+secret+'";'});
  try {const r=auditAiProject(root);assert.ok(!r.findings[0]?.evidence.includes(secret));
    assert.ok(r.findings[0]?.evidence.includes("[REDACTED]") || r.findings[0]?.evidence.includes("[REDACTED_SECRET]"));assert.ok(!renderAiAuditSarif(r).includes(secret));const s=JSON.parse(renderAiAuditSarif(r));assert.equal(s.version,"2.1.0");assert.equal(s.runs[0].results.length,1);}
  finally {rmSync(root,{recursive:true,force:true});}
});
test("returns an empty report when no risky patterns are present",()=>{
  const root=fixture({"src/index.ts":"export const answer = 42;"});
  try {const r=auditAiProject(root);assert.equal(r.findings.length,0);assert.equal(r.riskLevel,"none");}
  finally {rmSync(root,{recursive:true,force:true});}
});

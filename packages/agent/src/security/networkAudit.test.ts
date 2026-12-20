import assert from "node:assert/strict";
import {test} from "node:test";
import {assessSecurityHeaders,normalizeNetworkTarget} from "./networkAudit.js";
test("normalizes hostnames and rejects unsupported protocols and credentials",()=>{
  assert.equal(normalizeNetworkTarget("example.com").origin,"https://example.com");
  assert.equal(normalizeNetworkTarget("https://example.com/path").hostname,"example.com");
  assert.throws(()=>normalizeNetworkTarget("ftp://example.com"),/Only http/);
  assert.throws(()=>normalizeNetworkTarget("https://user:pass@example.com"),/credentials/);
});
test("reports missing HTTPS security headers",()=>{
  const findings=assessSecurityHeaders({},true);assert.equal(findings.length,5);assert.ok(findings.some(f=>f.ruleId==="SW-NET-001"));
});
test("does not require HSTS for plain HTTP",()=>{
  const findings=assessSecurityHeaders({"content-security-policy":"default-src 'self'","x-content-type-options":"nosniff","referrer-policy":"no-referrer","x-frame-options":"DENY"},false);
  assert.equal(findings.length,0);
});

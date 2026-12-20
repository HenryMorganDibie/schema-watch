import { lookup } from "node:dns/promises";
import tls from "node:tls";
import https from "node:https";

export interface NetworkFinding { ruleId:string; severity:"high"|"medium"|"low"; title:string; description:string; recommendation:string; }
export interface NetworkAuditReport {
  target:string; hostname:string; addresses:string[];
  tls:{checked:boolean;authorized?:boolean;expiresAt?:string;daysUntilExpiry?:number;error?:string};
  httpStatus?:number; findings:NetworkFinding[]; riskScore:number;
  riskLevel:"none"|"low"|"medium"|"high"; generatedAt:string;
}
export function normalizeNetworkTarget(input:string):URL {
  const url = new URL(input.includes("://") ? input : "https://"+input);
  if (!["http:","https:"].includes(url.protocol)) throw new Error("Only http:// and https:// targets are supported.");
  if (!url.hostname || url.username || url.password) throw new Error("Provide a hostname without embedded credentials.");
  if (url.hostname.length>253) throw new Error("Target hostname is too long.");
  return url;
}
export function assessSecurityHeaders(headers:Record<string,string|string[]|undefined>,httpsEnabled=true):NetworkFinding[] {
  const values = Object.fromEntries(Object.entries(headers).map(([k,v])=>[k.toLowerCase(),Array.isArray(v)?v.join(", "):v??""]));
  const checks = [
    ...(httpsEnabled?[{name:"strict-transport-security",id:"SW-NET-001",title:"HTTP Strict Transport Security is missing",severity:"medium" as const,fix:"Serve HSTS over HTTPS after confirming all subdomains support HTTPS."}]:[]),
    {name:"content-security-policy",id:"SW-NET-002",title:"Content Security Policy is missing",severity:"medium" as const,fix:"Define a restrictive Content-Security-Policy appropriate to the application."},
    {name:"x-content-type-options",id:"SW-NET-003",title:"X-Content-Type-Options is missing",severity:"low" as const,fix:"Set X-Content-Type-Options: nosniff."},
    {name:"referrer-policy",id:"SW-NET-004",title:"Referrer-Policy is missing",severity:"low" as const,fix:"Set a privacy-preserving Referrer-Policy such as strict-origin-when-cross-origin."},
    {name:"x-frame-options",id:"SW-NET-005",title:"Clickjacking protection header is missing",severity:"low" as const,fix:"Use frame-ancestors in CSP, or set X-Frame-Options where appropriate."}
  ];
  return checks.filter(c=>!values[c.name]).map(c=>({ruleId:c.id,severity:c.severity,title:c.title,
    description:"The response did not include the "+c.name+" header.",recommendation:c.fix}));
}
function tlsCheck(host:string,timeout:number):Promise<NetworkAuditReport["tls"]> {
  return new Promise(resolve=>{
    const socket=tls.connect({host,port:443,servername:host,rejectUnauthorized:false,timeout}); let done=false;
    const finish=(result:NetworkAuditReport["tls"])=>{if(done)return;done=true;socket.destroy();resolve(result);};
    socket.once("secureConnect",()=>{
      const cert=socket.getPeerCertificate(); const expiry=cert.valid_to?Date.parse(cert.valid_to):NaN;
      const days=Number.isFinite(expiry)?Math.floor((expiry-Date.now())/86400000):undefined;
      finish({checked:true,authorized:socket.authorized,...(cert.valid_to?{expiresAt:cert.valid_to}:{}),...(days!==undefined?{daysUntilExpiry:days}:{}),...(!socket.authorized?{error:String(socket.authorizationError??"certificate validation failed")}:{})});
    });
    socket.once("error",e=>finish({checked:true,error:e.message}));
    socket.once("timeout",()=>finish({checked:true,error:"TLS connection timed out"}));
  });
}
function headRequest(host:string,timeout:number):Promise<{status?:number;headers:Record<string,string|string[]|undefined>;error?:string}> {
  return new Promise(resolve=>{
    const req=https.request({hostname:host,port:443,path:"/",method:"HEAD",timeout,rejectUnauthorized:false},res=>{
      const headers=res.headers as Record<string,string|string[]|undefined>; const status=res.statusCode;
      res.resume(); res.once("end",()=>resolve({status,headers}));
    });
    req.once("error",e=>resolve({headers:{},error:e.message}));
    req.once("timeout",()=>req.destroy(new Error("HTTPS request timed out"))); req.end();
  });
}
export async function auditNetworkTarget(input:string,timeoutMs=5000):Promise<NetworkAuditReport> {
  const url=normalizeNetworkTarget(input); const hostname=url.hostname; const findings:NetworkFinding[]=[]; let addresses:string[]=[];
  try {
    addresses=(await lookup(hostname,{all:true,verbatim:true})).map(x=>x.address);
    if(!addresses.length) findings.push({ruleId:"SW-NET-006",severity:"high",title:"No DNS addresses resolved",description:"The target did not resolve to an IP address.",recommendation:"Check the hostname, DNS records and resolver configuration."});
  } catch(e) { findings.push({ruleId:"SW-NET-006",severity:"high",title:"DNS resolution failed",description:(e as Error).message,recommendation:"Check the hostname, authoritative DNS and resolver configuration."}); }
  let tlsResult:NetworkAuditReport["tls"]={checked:false}; let httpStatus:number|undefined;
  if(url.protocol==="https:") {
    tlsResult=await tlsCheck(hostname,timeoutMs);
    if(tlsResult.error||tlsResult.authorized===false) findings.push({ruleId:"SW-NET-007",severity:"high",title:"TLS certificate validation failed",description:tlsResult.error??"The certificate is not trusted.",recommendation:"Install a valid certificate for this hostname and ensure the complete certificate chain is served."});
    if(tlsResult.daysUntilExpiry!==undefined&&tlsResult.daysUntilExpiry<=30) findings.push({ruleId:"SW-NET-008",severity:tlsResult.daysUntilExpiry<=7?"high":"medium",title:"TLS certificate is expiring soon",description:"Certificate expires in "+tlsResult.daysUntilExpiry+" days ("+tlsResult.expiresAt+").",recommendation:"Renew the certificate and verify automatic renewal before expiry."});
    const response=await headRequest(hostname,timeoutMs); httpStatus=response.status;
    if(response.error) findings.push({ruleId:"SW-NET-009",severity:"medium",title:"HTTPS response could not be inspected",description:response.error,recommendation:"Verify the service is reachable and responds to a HEAD request; redirects are not followed."});
    else findings.push(...assessSecurityHeaders(response.headers,true));
  } else findings.push({ruleId:"SW-NET-010",severity:"high",title:"Target uses unencrypted HTTP",description:"The supplied target uses HTTP rather than HTTPS.",recommendation:"Serve the endpoint over HTTPS and redirect HTTP requests to HTTPS."});
  const weights={high:20,medium:10,low:4}; const riskScore=Math.min(100,findings.reduce((s,f)=>s+weights[f.severity],0));
  const riskLevel=findings.some(f=>f.severity==="high")?"high":findings.some(f=>f.severity==="medium")?"medium":findings.length?"low":"none";
  return {target:url.origin,hostname,addresses,tls:tlsResult,...(httpStatus!==undefined?{httpStatus}:{}),findings,riskScore,riskLevel,generatedAt:new Date().toISOString()};
}

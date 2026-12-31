import http from "node:http";
import { Readable } from "node:stream";

const PREFIX = "/odproxy/";
const MAX_BODY_BYTES = 32 * 1024 * 1024;
const MAX_CONCURRENT_BODY_READS = 2;
const MAX_REDIRECTS = 8;
const UPSTREAM_TIMEOUT_MS = 30_000;
const METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]);
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const ROOTS = Object.freeze(["boomlings.com","robtopgames.org","ngfiles.com","newgrounds.com","geometrydashfiles.b-cdn.net","geometrydashcontent.b-cdn.net","geometrydashfiles.com","geode-sdk.org","songfilehub.com","gdmobilewrlist.com"]);
const REQUEST_HOP = new Set(["connection","keep-alive","proxy-authenticate","proxy-authorization","te","trailer","transfer-encoding","upgrade","host","content-length","accept-encoding","origin","referer","cookie","cookie2","expect"]);
const RESPONSE_HOP = new Set([...REQUEST_HOP].filter(name=>name!=="content-length").concat("set-cookie","set-cookie2"));
const HTTP_ERROR_DETAILS = Object.freeze({
  520: { statusText: "Unknown Error", message: "The upstream returned an unknown server error." },
  521: { statusText: "Web Server Is Down", message: "The upstream web server is down." },
  522: { statusText: "Connection Timed Out", message: "The connection to the upstream web server timed out." },
  523: { statusText: "Origin Is Unreachable", message: "The upstream server is unreachable." },
  524: { statusText: "A Timeout Occurred", message: "The upstream connected but did not respond in time." },
  525: { statusText: "SSL Handshake Failed", message: "The TLS handshake with the upstream failed." },
  526: { statusText: "Invalid SSL Certificate", message: "The upstream TLS certificate is invalid." },
  527: { statusText: "Railgun Error", message: "The upstream gateway reported a Railgun error." },
  598: { statusText: "Network Read Timeout", message: "A network read timeout occurred." },
  599: { statusText: "Network Connect Timeout", message: "A network connection timeout occurred." },
});

export function isAllowedHost(value) {
  let host=String(value||"").toLowerCase();
  if(host.endsWith("."))host=host.slice(0,-1);
  if(!host||host.length>253)return false;
  const labels=host.split(".");
  if(labels.some(x=>!x||x.length>63||!/^[a-z0-9-]+$/.test(x)||x.startsWith("-")||x.endsWith("-")))return false;
  return ROOTS.some(root=>host===root||host.endsWith("."+root));
}
export function resolveUpstreamUrl(requestUrl) {
  const incoming=new URL(requestUrl);
  if(!incoming.pathname.startsWith(PREFIX))throw new TypeError("Outside proxy route");
  const rest=incoming.pathname.slice(PREFIX.length), slash=rest.indexOf("/");
  const host=(slash<0?rest:rest.slice(0,slash)).toLowerCase(), path=slash<0?"/":rest.slice(slash);
  if(!isAllowedHost(host))throw new TypeError("Upstream host is not allowed");
  const target=new URL("https://"+host+path+incoming.search);
  if(target.protocol!=="https:"||target.username||target.password||target.port||target.hostname!==host)throw new TypeError("Invalid upstream authority");
  return target;
}
function isDirectContentCdn(hostname) {
  return hostname==="geometrydashcontent.b-cdn.net"||hostname.endsWith(".geometrydashcontent.b-cdn.net");
}
function isBoomlingsHost(hostname) {
  return hostname==="boomlings.com"||hostname.endsWith(".boomlings.com");
}
function usesOpenDash(upstreamMode,target) {
  return upstreamMode==="opendash"&&!isDirectContentCdn(target.hostname);
}
function diagnosticStatus(value) {
  return /^\d{3}$/.test(value||"")?Number(value):value;
}
function acceptsHtml(request) {
  return (request.headers.get("Accept")||"").split(",").some(range=>{
    const [media,...parameters]=range.trim().split(";");
    if(media.trim().toLowerCase()!=="text/html")return false;
    const quality=parameters.find(parameter=>parameter.trim().toLowerCase().startsWith("q="));
    if(!quality)return true;
    const value=Number(quality.trim().slice(2));
    return Number.isFinite(value)&&value>0&&value<=1;
  });
}
function allowedOrigin(origin) {
  if(!origin||origin==="null")return true;
  try {
    const u=new URL(origin), pages=u.hostname==="gd-webport.pages.dev"||u.hostname.endsWith(".gd-webport.pages.dev");
    const local=(u.hostname==="localhost"||u.hostname==="127.0.0.1")&&(u.protocol==="http:"||u.protocol==="https:");
    return (u.protocol==="https:"&&pages)||local;
  } catch { return false; }
}
function createLimiter(limit) {
  let active=0;
  const waiting=[];
  return async function acquire() {
    if(active>=limit)await new Promise(resolve=>waiting.push(resolve));
    else active++;
    let released=false;
    return ()=>{
      if(released)return;
      released=true;
      const next=waiting.shift();
      if(next)next();
      else active--;
    };
  };
}
function errorResponse(message,status,request,allowCors=true,diagnostics={}) {
  const headers=new Headers({
    "Content-Type":"text/plain; charset=utf-8",
    "Cache-Control":"no-store",
    "X-ODProxy-Status":String(status),
    "X-ODProxy-Response-Status":String(status),
    "X-OpenDash-Status":diagnostics.openDashStatus||"not-reached",
    "X-Boomlings-Status":diagnostics.boomlingsStatus||"not-reached",
  });
  const origin=request.headers.get("Origin");
  if(allowCors&&origin&&allowedOrigin(origin)){
    headers.set("Access-Control-Allow-Origin","*");
    headers.set("Access-Control-Expose-Headers","X-ODProxy-Status, X-ODProxy-Response-Status, X-OpenDash-Status, X-Boomlings-Status");
  }
  return new Response(message,{status,headers});
}
function corsHeaders(request) {
  const h=new Headers({"Access-Control-Allow-Origin":"*","Access-Control-Allow-Methods":[...METHODS,"OPTIONS"].join(", "),"Access-Control-Max-Age":"86400","Access-Control-Expose-Headers":"Content-Type, Content-Length, Location, X-Proxy-Error-Description, X-ODProxy-Status, X-ODProxy-Response-Status, X-OpenDash-Status, X-Boomlings-Status","Cache-Control":"no-store"});
  const requested=request.headers.get("Access-Control-Request-Headers");
  if(requested){
    const names=requested.split(",").map(x=>x.trim().toLowerCase());
    if(names.some(x=>!/^[a-z0-9-]+$/.test(x)))throw new TypeError("Invalid CORS header");
    h.set("Access-Control-Allow-Headers",names.join(", "));
  } else h.set("Access-Control-Allow-Headers","content-type, authorization, x-requested-with");
  return h;
}
function requestHeaders(request) {
  const h=new Headers(request.headers);
  for(const name of [...h.keys()]){
    const lower=name.toLowerCase();
    if(REQUEST_HOP.has(lower)||lower.startsWith("cf-")||lower.startsWith("sec-")||lower.startsWith("x-forwarded-"))h.delete(name);
  }
  return h;
}
function responseHeaders(response,request,{routeDiagnostics,internalError}) {
  const h=new Headers(response.headers);
  for(const name of [...h.keys()]){
    const lower=name.toLowerCase();
    if(RESPONSE_HOP.has(lower)||lower.startsWith("cf-"))h.delete(name);
  }
  if(h.has("content-encoding")){
    h.delete("content-encoding");
    h.delete("content-length");
  }
  const origin=request.headers.get("Origin");
  h.delete("X-ODProxy-Internal-Error");
  h.delete("X-ODProxy-Next-Hop-Status");
  if(internalError){
    const descriptions={
      redirect_target_not_allowed:"ODProxy blocked an upstream redirect to a host outside its allowlist.",
      redirect_limit_exceeded:"ODProxy stopped the request after exceeding the upstream redirect limit.",
    };
    h.set("X-Proxy-Error-Description",descriptions[internalError]||"ODProxy generated an upstream routing error.");
    h.set("X-ODProxy-Status",String(response.status));
  }else{
    if(response.status>=400){
      const statusText=response.statusText||http.STATUS_CODES[response.status]||HTTP_ERROR_DETAILS[response.status]?.statusText||"Upstream HTTP error";
      h.set("X-Proxy-Error-Description",HTTP_ERROR_DETAILS[response.status]?.message||`The upstream returned HTTP ${response.status} (${statusText}).`);
    }
    h.set("X-ODProxy-Status","200");
  }
  h.set("X-OpenDash-Status",routeDiagnostics.openDashStatus);
  h.set("X-Boomlings-Status",routeDiagnostics.boomlingsStatus);
  h.set("X-ODProxy-Response-Status",String(response.status));
  if(origin&&allowedOrigin(origin)){
    h.set("Access-Control-Allow-Origin","*");
    h.set("Access-Control-Expose-Headers","Content-Type, Content-Length, Location, X-Proxy-Error-Description, X-ODProxy-Status, X-ODProxy-Response-Status, X-OpenDash-Status, X-Boomlings-Status");
  }
  h.set("Cache-Control","no-store");
  return h;
}
async function readBody(request,limit=MAX_BODY_BYTES,acquireSlot) {
  if(!request.body)return undefined;
  const release=await acquireSlot();
  let reader,total=0;
  const chunks=[];
  try {
    reader=request.body.getReader();
    while(true){
      const {done,value}=await reader.read();if(done)break;
      total+=value.byteLength;
      if(total>limit){await reader.cancel();throw new RangeError("Request body too large");}
      chunks.push(Buffer.from(value));
    }
    return {body:Buffer.concat(chunks,total),release};
  } catch(error) {
    release();
    throw error;
  } finally {
    reader?.releaseLock();
  }
}
async function fetchRedirects(fetchImpl,initialUrl,method,headers,body,signal,upstreamMode) {
  let target=initialUrl,currentMethod=method,currentBody=body,currentHeaders=new Headers(headers);
  const routeDiagnostics={openDashStatus:"not-used",boomlingsStatus:"not-applicable"};
  for(let redirects=0;;redirects++){
    const throughOpenDash=usesOpenDash(upstreamMode,target);
    let response;
    try{
      response=await fetchImpl(target.href,{method:currentMethod,headers:currentHeaders,body:currentMethod==="GET"||currentMethod==="HEAD"?undefined:currentBody,redirect:"manual",signal});
    }catch(error){
      if(throughOpenDash)routeDiagnostics.openDashStatus="no-http-response";
      if(isBoomlingsHost(target.hostname))routeDiagnostics.boomlingsStatus=throughOpenDash?"unknown":"no-http-response";
      const wrapped=new Error(error?.message||"Upstream request failed",{cause:error});
      wrapped.name=error?.name||"Error";
      wrapped.code=error?.code;
      wrapped.closeCode=error?.closeCode;
      wrapped.statusCode=error?.statusCode;
      wrapped.routeDiagnostics={...routeDiagnostics};
      wrapped.upstreamTarget=target;
      throw wrapped;
    }
    if(throughOpenDash){
      routeDiagnostics.openDashStatus=String(response.status);
      if(isBoomlingsHost(target.hostname)){
        const reported=response.headers.get("X-Boomlings-Status");
        routeDiagnostics.boomlingsStatus=reported&&/^[1-5][0-9]{2}$/.test(reported)?reported:"not-reported";
      }
    }else if(isBoomlingsHost(target.hostname)){
      routeDiagnostics.boomlingsStatus=String(response.status);
    }
    const location=response.headers.get("Location");
    if(!REDIRECTS.has(response.status)||!location)return {response,target,routeDiagnostics};
    if(redirects>=MAX_REDIRECTS){
      try{await response.body?.cancel();}catch{}
      return {response:new Response("Too many upstream redirects.",{status:508}),target,routeDiagnostics,internalError:"redirect_limit_exceeded"};
    }
    const next=new URL(location,target);
    if(next.protocol!=="https:"||next.username||next.password||next.port||!isAllowedHost(next.hostname)){
      try{await response.body?.cancel();}catch{}
      return {response:new Response("Upstream redirect target is not allowed.",{status:502}),target,routeDiagnostics,internalError:"redirect_target_not_allowed"};
    }
    if(next.origin!==target.origin){for(const name of [...currentHeaders.keys()])if(/^(authorization|proxy-authorization|cookie2?)$|(?:auth|token|secret|api[-_]?key|session|csrf|xsrf|credential|password)/i.test(name))currentHeaders.delete(name);}
    if((response.status===303&&currentMethod!=="HEAD")||((response.status===301||response.status===302)&&currentMethod==="POST")){
      currentMethod="GET";currentBody=undefined;currentHeaders.delete("content-type");currentHeaders.delete("content-encoding");
    }
    try{await response.body?.cancel();}catch{}
    target=next;
  }
}
const TRANSPORT_ERRORS = Object.freeze({
  ENOTFOUND: ["DNS_LOOKUP_FAILED", "The upstream hostname could not be resolved."],
  EAI_AGAIN: ["DNS_TEMPORARY_FAILURE", "The DNS resolver temporarily failed; retry later."],
  ECONNREFUSED: ["CONNECTION_REFUSED", "The upstream server refused the connection."],
  ECONNRESET: ["CONNECTION_RESET", "The upstream server reset the connection."],
  ETIMEDOUT: ["CONNECTION_TIMEOUT", "The upstream connection timed out."],
  EPIPE: ["CONNECTION_BROKEN", "The upstream connection closed unexpectedly."],
  UND_ERR_CONNECT_TIMEOUT: ["CONNECTION_TIMEOUT", "The upstream connection timed out."],
  UND_ERR_HEADERS_TIMEOUT: ["HEADERS_TIMEOUT", "The upstream did not send response headers in time."],
  UND_ERR_BODY_TIMEOUT: ["BODY_TIMEOUT", "The upstream response body timed out."],
  UND_ERR_SOCKET: ["UPSTREAM_SOCKET_ERROR", "The upstream socket closed unexpectedly."],
  ERR_TLS_CERT_ALTNAME_INVALID: ["TLS_HOSTNAME_MISMATCH", "The upstream TLS certificate does not match its hostname."],
  CERT_HAS_EXPIRED: ["TLS_CERTIFICATE_EXPIRED", "The upstream TLS certificate has expired."],
  DEPTH_ZERO_SELF_SIGNED_CERT: ["TLS_SELF_SIGNED_CERTIFICATE", "The upstream uses an untrusted self-signed TLS certificate."],
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: ["TLS_CERTIFICATE_UNTRUSTED", "The upstream TLS certificate chain could not be verified."],
});

function upstreamTimeoutResponse(target,routeDiagnostics,request) {
  const body={
    error:"Gateway Timeout",
    httpStatus:http.STATUS_CODES[504],
    status:504,
    category:"timeout",
    code:"UPSTREAM_TIMEOUT",
    message:"The upstream did not send response headers before the configured timeout.",
    details:"ODProxy stopped waiting for the configured upstream. The response body was not received.",
    upstreamHost:target.hostname,
    diagnostics:{
      odproxyStatus:504,
      openDashStatus:routeDiagnostics.openDashStatus,
      boomlingsStatus:routeDiagnostics.boomlingsStatus,
    },
  };
  const headers=new Headers({
    "Content-Type":"application/json; charset=utf-8",
    "Cache-Control":"no-store",
    "X-ODProxy-Status":"504",
    "X-ODProxy-Response-Status":"504",
    "X-OpenDash-Status":routeDiagnostics.openDashStatus,
    "X-Boomlings-Status":routeDiagnostics.boomlingsStatus,
  });
  const origin=request.headers.get("Origin");
  if(origin&&allowedOrigin(origin)){
    headers.set("Access-Control-Allow-Origin","*");
    headers.set("Access-Control-Expose-Headers","X-ODProxy-Status, X-ODProxy-Response-Status, X-OpenDash-Status, X-Boomlings-Status");
  }
  return new Response(JSON.stringify(body),{status:504,headers});
}

function transportErrorResponse(error,target,routeDiagnostics,request) {
  const rawCode=error?.closeCode??error?.code??error?.cause?.code??error?.statusCode??error?.status;
  const websocketCode=Number(rawCode);
  const websocket=websocketCode===1005;
  const mapped=TRANSPORT_ERRORS[String(rawCode)]||["UPSTREAM_ERROR","The proxy could not complete the upstream request."];
  const body={
    error:"Bad Gateway",
    httpStatus:http.STATUS_CODES[502],
    status:502,
    category:websocket?"websocket":"network",
    code:websocket?"WEBSOCKET_CLOSE_NO_STATUS":mapped[0],
    message:websocket
      ?"WebSocket closed without a status code (1005). This is a WebSocket close code, not an HTTP status."
      :mapped[1],
    details:websocket
      ?"The upstream transport reported close code 1005. Check the WebSocket relay or gateway; HTTP status 1005 does not exist."
      :mapped[0]==="UPSTREAM_ERROR"
        ?String(error?.cause?.message??error?.message??mapped[1]).replace(/https?:\/\/[^\s]+/g,"[upstream URL]").slice(0,240)
        :mapped[1],
    upstreamHost:target.hostname,
    diagnostics:{
      odproxyStatus:502,
      openDashStatus:routeDiagnostics.openDashStatus,
      boomlingsStatus:routeDiagnostics.boomlingsStatus,
    },
  };
  if(websocket)body.transportCode=1005;
  const response=new Response(JSON.stringify(body),{
    status:502,
    headers:{
      "Content-Type":"application/json; charset=utf-8",
      "Cache-Control":"no-store",
      "X-ODProxy-Status":"502",
      "X-ODProxy-Response-Status":"502",
      "X-OpenDash-Status":routeDiagnostics.openDashStatus,
      "X-Boomlings-Status":routeDiagnostics.boomlingsStatus,
    },
  });
  const origin=request.headers.get("Origin");
  if(origin&&allowedOrigin(origin)){
    const headers=new Headers(response.headers);
    headers.set("Access-Control-Allow-Origin","*");
    headers.set("Access-Control-Expose-Headers","X-ODProxy-Status, X-ODProxy-Response-Status, X-OpenDash-Status, X-Boomlings-Status");
    return new Response(response.body,{status:response.status,headers});
  }
  return response;
}

export function createProxyHandler({fetchImpl=globalThis.fetch,upstreamMode=process.env.UPSTREAM_MODE||"opendash",upstreamTimeoutMs=UPSTREAM_TIMEOUT_MS}={}) {
  if(!["direct","opendash"].includes(upstreamMode))throw new TypeError("UPSTREAM_MODE must be direct or opendash");
  const acquireBodySlot=createLimiter(MAX_CONCURRENT_BODY_READS);
  const selectedFetch=upstreamMode==="opendash"
    ? (url,init)=>{
        const target=new URL(url);
        /* Keep this exact, allowlisted legacy CDN on the proxy's direct
           upstream transport; all other hosts continue through OpenDash. */
        if(isDirectContentCdn(target.hostname)){
          return fetchImpl(target.href,init);
        }
        const bridgeUrl="https://opendashweb.com/odproxy/"+target.hostname+target.pathname+target.search;
        const headers=new Headers(init.headers);
        headers.set("Origin","https://opendashweb.com");
        headers.set("Referer","https://opendashweb.com/");
        return fetchImpl(bridgeUrl,{...init,headers});
      }
    : fetchImpl;
  return async function handle(request) {
    const incoming=new URL(request.url);
    if(incoming.pathname==="/healthz"&&(request.method==="GET"||request.method==="HEAD"))return new Response(request.method==="HEAD"?null:"ok",{status:200,headers:{"Content-Type":"text/plain; charset=utf-8","Cache-Control":"no-store"}});
    const origin=request.headers.get("Origin");
    if(!allowedOrigin(origin))return errorResponse("Origin is not allowed.",403,request,false);
    if(request.method==="OPTIONS"&&request.headers.has("Access-Control-Request-Method")){
      const method=request.headers.get("Access-Control-Request-Method").toUpperCase();
      if(!METHODS.has(method))return errorResponse("Requested method is not allowed.",405,request);
      try{return new Response(null,{status:204,headers:corsHeaders(request)});}catch{return errorResponse("Invalid CORS request.",400,request);}
    }
    if(!METHODS.has(request.method))return errorResponse("Method is not allowed.",405,request);
    let target;try{target=resolveUpstreamUrl(request.url);}catch{return errorResponse("Upstream host is not allowed.",403,request);}
    let body,releaseBodySlot;
    try{
      const bodyResult=request.method==="GET"||request.method==="HEAD"?undefined:await readBody(request,MAX_BODY_BYTES,acquireBodySlot);
      body=bodyResult?.body;
      releaseBodySlot=bodyResult?.release;
    }catch(error){if(error instanceof RangeError)return errorResponse("Request body is too large.",413,request);throw error;}
    const routedThroughOpenDash=usesOpenDash(upstreamMode,target);
    const timeoutController=new AbortController();
    const timeoutId=setTimeout(()=>timeoutController.abort(new DOMException("Upstream request timed out.","TimeoutError")),upstreamTimeoutMs);
    const upstreamSignal=AbortSignal.any([request.signal,timeoutController.signal]);
    try{
      const upstreamResult=await fetchRedirects(selectedFetch,target,request.method,requestHeaders(request),body,upstreamSignal,upstreamMode);
      releaseBodySlot?.();
      releaseBodySlot=undefined;
      const {response:upstream,routeDiagnostics,internalError}=upstreamResult;
      const headers=responseHeaders(upstream,request,{routeDiagnostics,internalError});
      const statusText=upstream.statusText||http.STATUS_CODES[upstream.status]||HTTP_ERROR_DETAILS[upstream.status]?.statusText||"";
      if(upstream.status>=400&&acceptsHtml(request)){
        const isBoomlings=routeDiagnostics.boomlingsStatus!=="not-applicable";
        const boomlingsStatus=headers.get("X-Boomlings-Status");
        const diagnostics={
          error:headers.get("X-Proxy-Error-Description"),
          requestedHost:target.hostname,
          layers:{
            odproxy:{
              status:diagnosticStatus(headers.get("X-ODProxy-Status")),
              result:headers.get("X-ODProxy-Status")==="200"
                ?"ODProxy received an HTTP response from its next hop."
                :"ODProxy generated this error while processing the upstream response.",
            },
            opendash:{status:diagnosticStatus(headers.get("X-OpenDash-Status"))},
            boomlings:{status:diagnosticStatus(isBoomlings?boomlingsStatus:"not-applicable")},
          },
          returnedResponse:{status:upstream.status,statusText},
        };
        try{await upstream.body?.cancel();}catch{}
        for(const name of ["content-length","content-range","content-encoding","content-md5","digest","etag","last-modified","accept-ranges","content-disposition"])headers.delete(name);
        headers.set("Content-Type","application/json; charset=utf-8");
        return new Response(JSON.stringify(diagnostics,null,2),{status:upstream.status,statusText,headers});
      }
      return new Response([204,205,304].includes(upstream.status)?null:upstream.body,{
        status:upstream.status,
        statusText,
        headers,
      });
    }catch(error){
      if(request.signal.aborted||error?.name==="AbortError"&&!timeoutController.signal.aborted)throw error;
      const failedTarget=error?.upstreamTarget||target;
      const routeDiagnostics=error?.routeDiagnostics||{
        openDashStatus:routedThroughOpenDash?"no-http-response":"not-used",
        boomlingsStatus:isBoomlingsHost(failedTarget.hostname)?routedThroughOpenDash?"unknown":"no-http-response":"not-applicable",
      };
      if(timeoutController.signal.aborted)return upstreamTimeoutResponse(failedTarget,routeDiagnostics,request);
      return transportErrorResponse(error,failedTarget,routeDiagnostics,request);
    }finally{
      releaseBodySlot?.();
      clearTimeout(timeoutId);
    }
  };
}
function writeResponse(response,outgoing) {
  outgoing.writeHead(response.status,Object.fromEntries(response.headers));
  if(!response.body){outgoing.end();return;}
  const stream=Readable.fromWeb(response.body);
  stream.on("error",()=>outgoing.destroy());
  stream.pipe(outgoing);
}
export function createProxyServer(options={}) {
  const handler=createProxyHandler(options);
  const server=http.createServer(async(incoming,outgoing)=>{
    const abort=new AbortController();
    incoming.once("aborted",()=>abort.abort());
    outgoing.once("close",()=>{if(!outgoing.writableEnded)abort.abort();});
    try{
      const headers=new Headers(incoming.headers);
      for(const name of ["host","connection","transfer-encoding","expect"])headers.delete(name);
      const method=incoming.method||"GET";
      const init={method,headers,signal:abort.signal};
      if(method!=="GET"&&method!=="HEAD"){
        init.body=Readable.toWeb(incoming);
        init.duplex="half";
      }
      const request=new Request("http://"+(incoming.headers.host||"localhost")+(incoming.url||"/"),init);
      writeResponse(await handler(request),outgoing);
    }catch(error){
      if(outgoing.destroyed)return;
      const status=error?.statusCode===413?413:400;
      outgoing.writeHead(status,{"Content-Type":"text/plain; charset=utf-8","Cache-Control":"no-store"});
      outgoing.end(status===413?"Request body is too large.":"Invalid proxy request.");
    }
  });
  server.headersTimeout=30_000;server.requestTimeout=120_000;server.keepAliveTimeout=5_000;
  return server;
}
if(process.argv[1]&&import.meta.url===new URL(process.argv[1],"file:").href){
  const server=createProxyServer(),port=Number(process.env.PORT)||10000;
  server.listen(port,"0.0.0.0",()=>process.stdout.write("Geometry Dash proxy listening on port "+port+"\n"));
  const shutdown=()=>server.close(()=>process.exit(0));
  process.once("SIGTERM",shutdown);process.once("SIGINT",shutdown);
}

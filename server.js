/*
 * ANTENA DO CÉREBRO
 * Node puro (http, https, tls) — zero npm install.
 * Escuta na porta 4242 em todas as interfaces (localhost + rede local), pra dar pra
 * acessar tanto do navegador desta máquina quanto de outro aparelho (ex: celular) na
 * mesma Wi-Fi. Faz duas coisas:
 *   GET  /ou /cerebro.html -> serve o próprio cerebro.html (pra abrir de outro aparelho
 *                             direto pelo navegador, sem precisar baixar o arquivo nele)
 *   GET  /proxy?url=...  -> libera CORS pra buscar agenda (iCal) e notícias (Google News RSS)
 *   POST /emails         -> conecta via IMAP (TLS) e devolve e-mails recentes, só leitura
 */

import http from "node:http";
import https from "node:https";
import tls from "node:tls";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CEREBRO_HTML_PATH = path.join(__dirname, "cerebro.html");

const PORT = 4242;
const ALLOWED_PROXY_HOSTS = ["calendar.google.com", "news.google.com"];
const ALLOWED_IMAP_HOSTS = ["imap.gmail.com"];
const USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

function mask(s){
  if(!s) return s;
  const str = String(s);
  if(str.length <= 4) return "****";
  return str.slice(0, 2) + "****" + str.slice(-2);
}

function setCors(res){
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
}

/* ============ PROXY (agenda / notícias) ============ */

function fetchWithRedirects(urlObj, redirectsLeft, cb){
  const options = {
    hostname: urlObj.hostname,
    path: urlObj.pathname + urlObj.search,
    method: "GET",
    headers: { "User-Agent": USER_AGENT, "Accept": "*/*" }
  };
  const req = https.request(options, function(r){
    if([301, 302, 303, 307, 308].indexOf(r.statusCode) !== -1 && r.headers.location && redirectsLeft > 0){
      let nextUrl;
      try{ nextUrl = new URL(r.headers.location, urlObj); }
      catch(e){ r.resume(); cb(new Error("Redirecionamento inválido")); return; }
      if(ALLOWED_PROXY_HOSTS.indexOf(nextUrl.hostname) === -1){
        r.resume();
        cb(new Error("Redirecionamento para host não permitido: " + nextUrl.hostname));
        return;
      }
      r.resume();
      fetchWithRedirects(nextUrl, redirectsLeft - 1, cb);
      return;
    }
    const chunks = [];
    r.on("data", function(c){ chunks.push(c); });
    r.on("end", function(){ cb(null, Buffer.concat(chunks), r.headers["content-type"]); });
  });
  req.on("error", cb);
  req.setTimeout(15000, function(){ req.destroy(new Error("Tempo esgotado ao buscar a URL")); });
  req.end();
}

function handleProxy(parsedUrl, res){
  const target = parsedUrl.searchParams.get("url");
  if(!target){ res.writeHead(400, { "Content-Type": "application/json" }); res.end(JSON.stringify({ erro: "Parâmetro url ausente" })); return; }

  let targetUrl;
  try{ targetUrl = new URL(target); }
  catch(e){ res.writeHead(400, { "Content-Type": "application/json" }); res.end(JSON.stringify({ erro: "URL inválida" })); return; }

  if(ALLOWED_PROXY_HOSTS.indexOf(targetUrl.hostname) === -1){
    console.log("[antena] bloqueado proxy para host não permitido: " + targetUrl.hostname);
    res.writeHead(403, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ erro: "Host não permitido: " + targetUrl.hostname }));
    return;
  }

  fetchWithRedirects(targetUrl, 3, function(err, data, contentType){
    if(err){
      res.writeHead(502, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ erro: "Falha ao buscar: " + err.message }));
      return;
    }
    res.writeHead(200, { "Content-Type": contentType || "text/plain; charset=utf-8" });
    res.end(data);
  });
}

/* ============ IMAP MÍNIMO (via tls puro) ============ */

function imapQuote(s){
  return '"' + String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}

function makeImapReader(socket){
  let buf = Buffer.alloc(0);
  let resolver = null;

  socket.on("data", function(chunk){
    buf = Buffer.concat([buf, chunk]);
    flush();
  });

  function tryExtractLogicalLine(){
    let parts = [];
    let cursor = buf;
    let totalConsumed = 0;
    while(true){
      const idx = cursor.indexOf("\r\n");
      if(idx === -1) return null;
      const segment = cursor.slice(0, idx);
      const afterCRLF = cursor.slice(idx + 2);
      const segStr = segment.toString("latin1");
      const m = /\{(\d+)\+?\}$/.exec(segStr);
      if(m){
        const n = parseInt(m[1], 10);
        if(afterCRLF.length < n) return null;
        const literal = afterCRLF.slice(0, n);
        const textPart = segStr.slice(0, segStr.length - m[0].length);
        parts.push({ type: "text", data: textPart });
        parts.push({ type: "literal", data: literal });
        cursor = afterCRLF.slice(n);
        continue;
      } else {
        parts.push({ type: "text", data: segStr });
        buf = afterCRLF;
        return parts;
      }
    }
  }

  function flush(){
    if(!resolver) return;
    const r = tryExtractLogicalLine();
    if(r){ const res = resolver; resolver = null; res(r); }
  }

  function readLogicalLine(timeoutMs){
    return new Promise(function(resolve, reject){
      const immediate = tryExtractLogicalLine();
      if(immediate){ resolve(immediate); return; }
      let done = false;
      const t = setTimeout(function(){
        if(!done){ done = true; resolver = null; reject(new Error("IMAP_TIMEOUT")); }
      }, timeoutMs || 15000);
      resolver = function(val){
        if(done) return;
        done = true;
        clearTimeout(t);
        resolve(val);
      };
    });
  }

  return { readLogicalLine: readLogicalLine };
}

function flattenText(parts){
  return parts.filter(function(p){ return p.type === "text"; }).map(function(p){ return p.data; }).join(" ");
}
function literalsOf(parts){
  return parts.filter(function(p){ return p.type === "literal"; }).map(function(p){ return p.data; });
}
function isTagged(parts, tag){
  return flattenText(parts).indexOf(tag + " ") === 0;
}
function isOkLine(parts, tag){
  return new RegExp("^" + tag + " OK").test(flattenText(parts));
}

function parseHeaders(raw){
  const unfolded = raw.replace(/\r\n[ \t]+/g, " ");
  const lines = unfolded.split(/\r\n/).filter(Boolean);
  const map = {};
  lines.forEach(function(line){
    const idx = line.indexOf(":");
    if(idx === -1) return;
    const key = line.slice(0, idx).trim().toLowerCase();
    const val = line.slice(idx + 1).trim();
    map[key] = val;
  });
  return map;
}

function decodeQ(data){
  const withSpaces = data.replace(/_/g, " ");
  const bytes = [];
  for(let i = 0; i < withSpaces.length; i++){
    if(withSpaces[i] === "=" && /^[0-9A-Fa-f]{2}$/.test(withSpaces.substr(i + 1, 2))){
      bytes.push(parseInt(withSpaces.substr(i + 1, 2), 16));
      i += 2;
    } else {
      bytes.push(withSpaces.charCodeAt(i));
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

function decodeMimeWords(str){
  if(!str) return "";
  return str.replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=\s*/g, function(_, charset, enc, data){
    try{
      if(enc.toUpperCase() === "B") return Buffer.from(data, "base64").toString("utf8");
      return decodeQ(data);
    }catch(e){ return data; }
  });
}

function decodeQuotedPrintable(text){
  const unfolded = text.replace(/=\r\n/g, "");
  const bytes = [];
  for(let i = 0; i < unfolded.length; i++){
    if(unfolded[i] === "=" && /^[0-9A-Fa-f]{2}$/.test(unfolded.substr(i + 1, 2))){
      bytes.push(parseInt(unfolded.substr(i + 1, 2), 16));
      i += 2;
    } else {
      bytes.push(unfolded.charCodeAt(i));
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

function decodeBodyByEncoding(text, enc){
  enc = (enc || "").toLowerCase().trim();
  if(enc === "base64"){
    try{ return Buffer.from(text.replace(/\s+/g, ""), "base64").toString("utf8"); }catch(e){ return text; }
  }
  if(enc === "quoted-printable") return decodeQuotedPrintable(text);
  return text;
}

function stripHtml(html){
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function truncate(s){
  s = (s || "").replace(/\s+/g, " ").trim();
  return s.length > 500 ? s.slice(0, 500) + "…" : s;
}

function extractSnippet(headers, bodyRaw){
  const ct = (headers["content-type"] || "").toLowerCase();
  if(ct.indexOf("multipart/") !== -1){
    const boundaryMatch = /boundary="?([^";]+)"?/i.exec(headers["content-type"] || "");
    if(boundaryMatch){
      const boundary = boundaryMatch[1];
      const segments = bodyRaw.split("--" + boundary);
      let plain = null, html = null;
      segments.forEach(function(seg){
        const segTrim = seg.replace(/^\r\n/, "");
        if(!segTrim || segTrim.trim() === "" || segTrim.trim() === "--") return;
        const headerEnd = segTrim.indexOf("\r\n\r\n");
        if(headerEnd === -1) return;
        const segHeaders = parseHeaders(segTrim.slice(0, headerEnd));
        const segBody = segTrim.slice(headerEnd + 4);
        const segCt = (segHeaders["content-type"] || "").toLowerCase();
        const decoded = decodeBodyByEncoding(segBody, segHeaders["content-transfer-encoding"]);
        if(segCt.indexOf("text/plain") !== -1 && plain === null) plain = decoded;
        else if(segCt.indexOf("text/html") !== -1 && html === null) html = decoded;
      });
      if(plain !== null) return truncate(plain);
      if(html !== null) return truncate(stripHtml(html));
      return truncate(bodyRaw);
    }
  }
  const decoded = decodeBodyByEncoding(bodyRaw, headers["content-transfer-encoding"]);
  if(ct.indexOf("text/html") !== -1) return truncate(stripHtml(decoded));
  return truncate(decoded);
}

const HEADER_FIELDS = "(FROM SUBJECT DATE MESSAGE-ID CONTENT-TYPE CONTENT-TRANSFER-ENCODING)";

function fetchAccountEmails(opts){
  return new Promise(function(resolve, reject){
    let settled = false;
    function safeResolve(v){ if(!settled){ settled = true; resolve(v); } }
    function safeReject(e){ if(!settled){ settled = true; reject(e); } }

    let tagCounter = 0;
    function nextTag(){ tagCounter++; return "A" + tagCounter; }

    const socket = tls.connect({ host: opts.host, port: opts.port || 993, servername: opts.host }, function(){
      run().then(function(v){ safeResolve(v); }).catch(safeReject).then(function(){
        try{ socket.end(); }catch(e){}
      });
    });
    socket.on("error", safeReject);
    socket.setTimeout(25000, function(){
      safeReject(new Error("IMAP_TIMEOUT"));
      socket.destroy();
    });

    async function run(){
      const reader = makeImapReader(socket);
      function send(cmd){ socket.write(cmd + "\r\n"); }

      await reader.readLogicalLine(); // greeting

      const loginTag = nextTag();
      send(loginTag + " LOGIN " + imapQuote(opts.usuario) + " " + imapQuote(opts.senhaApp));
      let line;
      do{ line = await reader.readLogicalLine(); } while(!isTagged(line, loginTag));
      if(!isOkLine(line, loginTag)) throw new Error("LOGIN_FAILED");

      const examTag = nextTag();
      send(examTag + " EXAMINE INBOX");
      let total = 0;
      do{
        line = await reader.readLogicalLine();
        const text = flattenText(line);
        const m = /^\* (\d+) EXISTS/.exec(text);
        if(m) total = parseInt(m[1], 10);
      } while(!isTagged(line, examTag));

      const results = [];
      const qty = Math.min(opts.quantidade || 20, total);
      const start = Math.max(1, total - qty + 1);

      for(let seq = total; seq >= start; seq--){
        const fTag = nextTag();
        send(fTag + " FETCH " + seq + " (FLAGS BODY.PEEK[HEADER.FIELDS " + HEADER_FIELDS + "] BODY.PEEK[TEXT])");
        let fetchLine = null, doneLine = null;
        while(true){
          const l = await reader.readLogicalLine();
          const t = flattenText(l);
          if(t.indexOf("* ") === 0 && t.indexOf("FETCH") !== -1) fetchLine = l;
          if(isTagged(l, fTag)){ doneLine = l; break; }
        }
        if(fetchLine && isOkLine(doneLine, fTag)){
          const literals = literalsOf(fetchLine);
          const headerRaw = literals[0] ? literals[0].toString("utf8") : "";
          const bodyRaw = literals[1] ? literals[1].toString("utf8") : "";
          const flagsMatch = /FLAGS \(([^)]*)\)/.exec(flattenText(fetchLine));
          const seen = flagsMatch ? flagsMatch[1].indexOf("\\Seen") !== -1 : false;
          const headers = parseHeaders(headerRaw);
          results.push({
            id: headers["message-id"] || ("seq-" + seq + "-" + opts.host),
            remetente: decodeMimeWords(headers["from"] || ""),
            assunto: decodeMimeWords(headers["subject"] || ""),
            data: headers["date"] || "",
            trecho: extractSnippet(headers, bodyRaw),
            lido: seen
          });
        }
      }

      const logoutTag = nextTag();
      send(logoutTag + " LOGOUT");
      return results;
    }
  });
}

function friendlyImapError(msg){
  if(/LOGIN_FAILED/.test(msg)) return "Senha de app inválida ou verificação em 2 etapas desativada — refaça em myaccount.google.com/apppasswords";
  if(/IMAP_TIMEOUT/.test(msg)) return "Tempo esgotado ao conectar no servidor de e-mail.";
  if(/ENOTFOUND|ECONNREFUSED/.test(msg)) return "Não consegui conectar nesse servidor de e-mail.";
  return "Não consegui acessar essa caixa de entrada.";
}

function handleEmails(payload, res){
  const host = payload.host || "imap.gmail.com";
  const usuario = payload.usuario;
  const senhaApp = (payload.senhaApp || "").replace(/\s+/g, "");
  const quantidade = payload.quantidade || 20;

  if(ALLOWED_IMAP_HOSTS.indexOf(host) === -1){
    console.log("[antena] bloqueado IMAP para host não permitido: " + host);
    res.writeHead(403, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ erro: "Host IMAP não permitido: " + host }));
    return;
  }
  if(!usuario || !senhaApp){
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ erro: "Usuário ou senha de app ausente" }));
    return;
  }

  console.log("[antena] buscando e-mails de " + mask(usuario) + " em " + host);

  fetchAccountEmails({ host: host, port: 993, usuario: usuario, senhaApp: senhaApp, quantidade: quantidade })
    .then(function(emails){
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, emails: emails }));
    })
    .catch(function(err){
      console.log("[antena] erro IMAP (" + mask(usuario) + "): " + err.message);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, erro: friendlyImapError(err.message) }));
    });
}

/* ============ SERVIDOR HTTP ============ */

const server = http.createServer(function(req, res){
  setCors(res);

  if(req.method === "OPTIONS"){
    res.writeHead(204);
    res.end();
    return;
  }

  let parsedUrl;
  try{ parsedUrl = new URL(req.url, "http://127.0.0.1:" + PORT); }
  catch(e){ res.writeHead(400); res.end("Requisição inválida"); return; }

  if(req.method === "GET" && (parsedUrl.pathname === "/" || parsedUrl.pathname === "/cerebro.html")){
    fs.readFile(CEREBRO_HTML_PATH, function(err, data){
      if(err){
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("cerebro.html não encontrado na mesma pasta do server.js");
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(data);
    });
    return;
  }

  if(req.method === "GET" && parsedUrl.pathname === "/proxy"){
    handleProxy(parsedUrl, res);
    return;
  }

  if(req.method === "POST" && parsedUrl.pathname === "/emails"){
    let body = "";
    let tooBig = false;
    req.on("data", function(chunk){
      body += chunk;
      if(body.length > 1e6){ tooBig = true; req.destroy(); }
    });
    req.on("end", function(){
      if(tooBig) return;
      let payload;
      try{ payload = JSON.parse(body); }
      catch(e){ res.writeHead(400, { "Content-Type": "application/json" }); res.end(JSON.stringify({ erro: "JSON inválido" })); return; }
      handleEmails(payload, res);
    });
    return;
  }

  res.writeHead(404, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ erro: "Rota não encontrada" }));
});

server.on("error", function(err){
  if(err.code === "EADDRINUSE"){
    console.log("⚠️  A porta " + PORT + " já está em uso. Feche o outro processo (outra antena rodando?) e tente de novo.");
    process.exit(1);
  } else {
    console.log("Erro no servidor: " + err.message);
  }
});

function getLanIps(){
  const ifaces = os.networkInterfaces();
  const ips = [];
  Object.keys(ifaces).forEach(function(name){
    (ifaces[name] || []).forEach(function(iface){
      if(iface.family === "IPv4" && !iface.internal) ips.push(iface.address);
    });
  });
  return ips;
}

server.listen(PORT, "0.0.0.0", function(){
  console.log("⚡ ANTENA DO JARVIS ONLINE — porta " + PORT + ". Pode abrir o cerebro.html.");
  const ips = getLanIps();
  if(ips.length){
    console.log("📡 Também acessível pela rede local (pra usar de outro aparelho, ex: celular):");
    ips.forEach(function(ip){ console.log("   http://" + ip + ":" + PORT); });
    console.log('⚠️  Qualquer aparelho na mesma Wi-Fi consegue acessar a antena enquanto ela estiver rodando. Cole um desses endereços no campo "Endereço da antena" (⚙) do outro aparelho.');
  }
});

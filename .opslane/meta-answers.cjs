// Lets a tester make Meta (graph.facebook.com) send a broken, late or dropped answer, without changing the
// app (ENG-3703). Write a JSON list of rules to /tmp/meta-answers.json in the app container; it is read again
// on every Graph request, and without that file every request goes where it always goes. The first matching
// rule answers:
//   {"path": "/customaudiences", "method": "GET", "status": 200, "body": {}, "delay_ms": 0, "disconnect": false, "times": 1}
// Only `path` is required: a part of the URL path, without the query. `body` is sent as JSON, or as it is when
// it is text. Each replaced answer is a line in the app log, "[opslane] Meta answer replaced", with no query,
// since the access token is in there.
// test-env/Dockerfile.backend puts this file at the top of the built server: Opslane starts the app with its
// own copies of the other files in this folder, so a change there never reaches the app (runs 3482 and 3603).
// It does nothing without DYNAMODB_ENDPOINT, which only Opslane's container sets.
function replaceMetaAnswers() {
  const fs = require("node:fs");
  const http = require("node:http");
  const https = require("node:https");

  const RULES_FILE = process.env.META_ANSWERS_FILE || "/tmp/meta-answers.json";
  // Meta's own host, or Meta's version in the path (/v25.0/...) in case the request already points at the fake Meta.
  const isGraph = (host, path) => host === "graph.facebook.com" || /^\/v\d+\.0\//.test(path);
  let rulesText = "";
  let used = new Map();

  function readRules() {
    let text = "";
    try {
      text = fs.readFileSync(RULES_FILE, "utf8");
    } catch (error) {
      if (error.code !== "ENOENT") console.error(`[opslane] ${RULES_FILE} can't be read: ${error.code}`);
    }
    // A changed file starts counting `times` from zero again.
    if (text !== rulesText) { rulesText = text; used = new Map(); }
    if (!text.trim()) return [];
    try {
      const rules = JSON.parse(text);
      if (Array.isArray(rules)) return rules;
    } catch { /* reported below */ }
    console.error(`[opslane] ${RULES_FILE} is not a JSON list, so no Meta answer is replaced`);
    return [];
  }

  function ruleFor(method, path) {
    const rules = readRules();
    const index = rules.findIndex((rule, i) => typeof rule?.path === "string" && rule.path !== "" && path.includes(rule.path)
      && (!rule.method || String(rule.method).toUpperCase() === method)
      && (rule.times === undefined || (used.get(i) || 0) < rule.times));
    if (index === -1) return null;
    used.set(index, (used.get(index) || 0) + 1);
    const rule = rules[index];
    const what = rule.disconnect ? "connection dropped" : `status ${rule.status ?? 200}, body ${JSON.stringify(rule.body === undefined ? {} : rule.body).slice(0, 200)}`;
    console.error(`[opslane] Meta answer replaced: ${method} ${path} -> ${what}${rule.delay_ms ? `, after ${rule.delay_ms} ms` : ""}`);
    return rule;
  }

  // The broken answer comes over a real connection, from a small server inside the app process.
  const waiting = new Map();
  let lastId = 0;
  const server = http.createServer((req, res) => {
    const rule = waiting.get(req.url) || {};
    waiting.delete(req.url);
    req.resume();
    setTimeout(() => {
      if (rule.disconnect) return req.socket.destroy();
      const text = typeof rule.body === "string";
      // An impossible status would throw here and stop the whole app.
      const status = Number.isInteger(rule.status) && rule.status >= 200 && rule.status <= 599 ? rule.status : 200;
      if (rule.status !== undefined && status !== rule.status) console.error(`[opslane] ${rule.status} is not a usable status, so 200 was sent`);
      res.writeHead(status, { "content-type": text ? "text/html" : "application/json", connection: "close" });
      res.end(text ? rule.body : JSON.stringify(rule.body === undefined ? {} : rule.body));
    }, rule.delay_ms || 0);
  });
  server.on("error", (error) => console.error(`[opslane] Meta answers can't be replaced: ${error.code}`));
  server.listen(0, "127.0.0.1");
  server.unref();
  function localPath(rule) {
    const path = `/${++lastId}`;
    waiting.set(path, rule);
    return path;
  }

  // axios and Meta's SDK. Through a proxy the host is only in the path or in the Host header.
  function target(input, options) {
    const url = typeof input === "string" ? new URL(input) : input instanceof URL ? input : null;
    const o = { ...(url ? { hostname: url.hostname, path: url.pathname + url.search } : input), ...(options || {}) };
    const path = String(o.path || "/");
    const header = Object.entries(o.headers || {}).find(([k]) => k.toLowerCase() === "host");
    const absolute = /^https?:\/\/([^/:?]+)(?::\d+)?(.*)$/.exec(path);
    const host = absolute ? absolute[1] : String(header?.[1] || o.hostname || o.host || "").split(":")[0];
    const urlPath = (absolute ? absolute[2] : path).split("?")[0];
    return isGraph(host, urlPath) ? { options: o, method: String(o.method || "GET").toUpperCase(), path: urlPath } : null;
  }

  const realHttpRequest = http.request;
  for (const mod of [http, https]) {
    const realRequest = mod.request;
    mod.request = function (...args) {
      const callback = args.find((a) => typeof a === "function");
      const rest = args.filter((a) => typeof a !== "function");
      const graph = server.listening ? target(rest[0], rest[1]) : null;
      const rule = graph && ruleFor(graph.method, graph.path);
      if (!rule) return realRequest.apply(this, args);
      const { headers, timeout, signal } = graph.options;
      return realHttpRequest({ hostname: "127.0.0.1", port: server.address().port, path: localPath(rule), method: graph.method, headers, timeout, signal, agent: false }, callback);
    };
    mod.get = function (...args) {
      const req = mod.request(...args);
      req.end();
      return req;
    };
  }

  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? String(input) : input.url, "http://localhost");
    const method = String(init?.method || (typeof input === "object" && input.method) || "GET").toUpperCase();
    const rule = server.listening && isGraph(url.hostname, url.pathname) ? ruleFor(method, url.pathname) : null;
    if (!rule) return realFetch(input, init);
    return realFetch(`http://127.0.0.1:${server.address().port}${localPath(rule)}`, { method, signal: init?.signal || input.signal });
  };
  console.error(`[opslane] Meta answers can be replaced with ${RULES_FILE}`);
}
if (process.env.DYNAMODB_ENDPOINT) {
  try {
    replaceMetaAnswers();
  } catch (error) {
    console.error(`[opslane] Meta answers can't be replaced: ${error.message}`);
  }
}

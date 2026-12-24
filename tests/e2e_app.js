// End-to-end test of the web app in a real browser (Edge or Chrome, headless), no dependencies.
// Opens every district x crop x season with a peer group and compares what the page SHOWS with the
// model's output in data/processed/, then tries bad links, language, search and CSV, and times it.
// Run:  node tests/e2e_app.js checks [folder]    the checks, and screenshots if a folder is given
//       node tests/e2e_app.js timing [folder]    page load and view change times (run it on its own)
// Needs Node 22+.
const fs = require("fs"), path = require("path"), http = require("http"), os = require("os");
const { spawn } = require("child_process");

const root = path.join(__dirname, ".."), app = path.join(root, "app"), mode = process.argv[2] || "checks", outDir = process.argv[3];
const browserPath = process.env.BROWSER_PATH || ["C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Google/Chrome/Application/chrome.exe", "/usr/bin/google-chrome", "/usr/bin/chromium"].find((p) => fs.existsSync(p));
if (!browserPath) { console.log("e2e check skipped: no Edge or Chrome found (set BROWSER_PATH)"); process.exit(0); }

const csv = (f) => {
  const [head, ...lines] = fs.readFileSync(path.join(root, "data/processed", f), "utf8").trim().split(/\r?\n/).map((l) => l.split(","));
  return lines.map((l) => Object.fromEntries(head.map((h, i) => [h, l[i]])));
};
const fmt = (v) => Math.round(Number(v)).toLocaleString("en-US");
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".png": "image/png", ".mp4": "video/mp4" };
const stats = (a) => { const s = [...a].sort((x, y) => x - y), q = (p) => +s[Math.min(s.length - 1, Math.floor(p * s.length))].toFixed(1);
  return { n: s.length, median: q(0.5), p95: q(0.95), max: +s.at(-1).toFixed(1) }; };
const areas = {};
const check = (area, ok, message) => { const a = (areas[area] ??= { cases: 0, passed: 0, failures: [] }); a.cases++; ok ? a.passed++ : a.failures.push(message); };

(async () => {
  const server = http.createServer((q, r) => {
    const f = path.join(app, decodeURIComponent(new URL(q.url, "http://x").pathname).replace(/\/$/, "/index.html"));
    if (!f.startsWith(app) || !fs.existsSync(f)) { r.writeHead(404); return r.end(); }
    r.writeHead(200, { "Content-Type": types[path.extname(f)] || "application/octet-stream", "Cache-Control": "no-store" });
    fs.createReadStream(f).pipe(r);
  }).listen(0, "127.0.0.1");
  await new Promise((ok) => server.once("listening", ok));
  const base = `http://127.0.0.1:${server.address().port}/`;
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "yieldgap-e2e-"));
  const child = spawn(browserPath, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--disable-extensions",
    "--host-resolver-rules=MAP *.test 127.0.0.1",     // a.test, b.test, c.test: one process per tab
    "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows",
    "--disable-ipc-flooding-protection",   // Chromium otherwise slows down a page that changes its address this often
    "--window-size=1440,900", "about:blank"], { stdio: "ignore" });
  const portFile = path.join(profile, "DevToolsActivePort");
  for (let i = 0; i < 100 && !fs.existsSync(portFile); i++) await new Promise((r) => setTimeout(r, 200));
  const port = fs.readFileSync(portFile, "utf8").split("\n")[0];
  const requests = [], errors = [];
  const connect = async (target, host = "127.0.0.1") => {
    const ws = new WebSocket(target.webSocketDebuggerUrl), waiting = {}; let id = 0, loaded = () => {}, n = 0;
    await new Promise((ok) => (ws.onopen = ok));
    ws.onmessage = (m) => {
      const d = JSON.parse(m.data);
      if (d.id) { waiting[d.id](d); delete waiting[d.id]; }
      if (d.method === "Page.loadEventFired") loaded();
      if (d.method === "Network.requestWillBeSent") requests.push(d.params.request.url);
      if (d.method === "Runtime.exceptionThrown") errors.push(d.params.exceptionDetails.exception?.description || d.params.exceptionDetails.text);
    };
    const send = (method, params = {}) => new Promise((ok) => { waiting[++id] = ok; ws.send(JSON.stringify({ id, method, params })); });
    const js = async (expression) => {
      const { result } = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || "evaluation failed");
      return result.result.value;
    };
    const open = async (rest = "") => { const done = new Promise((ok) => (loaded = ok)); await send("Page.navigate", { url: `${base.replace("127.0.0.1", host)}?t=${++n}${rest}` }); await done; };
    for (const d of ["Page", "Network", "Runtime", "Performance"]) await send(`${d}.enable`);
    return { ws, send, js, open };
  };
  const newTab = async (host) => connect(await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: "PUT" })).json(), host);
  const { ws, send, js, open } = await connect((await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => t.type === "page"));
  const shot = async (name) => { if (outDir) { await new Promise((r) => setTimeout(r, 900));
    const s = await send("Page.captureScreenshot", { format: "png" }); fs.writeFileSync(path.join(outDir, name), Buffer.from(s.result.data, "base64")); } };
  const result = {};
  try {
    // 1. Every peer group: names, yields and best district on the page = the model's output file.
    const peers = csv("peer_districts.csv"), gaps = csv("yield_gaps.csv");
    const visit = (list) => `(async () => {
      const out = [];
      for (const [s, c, d] of ${JSON.stringify(list.map((r) => [r.season, r.crop, r.district]))}) {
        const t0 = performance.now();
        const changed = new Promise((ok) => addEventListener("hashchange", ok, { once: true }));
        location.hash = [s, c, d, "similar"].map(encodeURIComponent).join("/");
        await Promise.race([changed, new Promise((r) => setTimeout(r, 100))]);
        document.body.offsetHeight;                           // include layout in the time
        out.push({ ms: performance.now() - t0, title: document.getElementById("district-title").textContent,
          list: [...document.querySelectorAll("#pane-similar .ranking li")].map((li) => [li.querySelector(".r-name").textContent, li.querySelector(".r-val").textContent]),
          note: document.querySelector("#pane-similar .peer-note")?.textContent || "", summary: document.getElementById("pane-summary").textContent });
      }
      return out; })()`;
    result.browser = (await send("Browser.getVersion")).result.product;
    if (mode === "timing") {
    // One view at a time: 100 cases spread over all crops.
    await open("#B/Cassava/Rusizi/similar");
    result.update_ms = stats((await js(visit(peers.filter((_, i) => i % 7 === 3).slice(0, 100)))).map((v) => v.ms));

    // 5. Loading time, 20 fresh loads (HTTP cache off).
    const loads = [];
    for (let i = 0; i < 20; i++) { await open("#A/Maize/Bugesera"); await new Promise((r) => setTimeout(r, 60));
      loads.push(await js(`performance.getEntriesByType("navigation")[0].loadEventEnd`)); }
    result.load_ms = stats(loads);
    result.js_heap_mb = +((await send("Performance.getMetrics")).result.metrics.find((m) => m.name === "JSHeapUsedSize").value / 1048576).toFixed(1);
    } else {
    const TABS = 3, size = Math.ceil(peers.length / TABS);      // three tabs at once, a third of the cases each
    const views = (await Promise.all([...Array(TABS).keys()].map(async (i) => {
      const tab = await newTab(`${"abc"[i]}.test`);
      await tab.open("#B/Cassava/Rusizi/similar");
      const out = await tab.js(visit(peers.slice(i * size, (i + 1) * size)));
      tab.send("Page.close");
      return out;
    }))).flat();
    const gapOf = Object.fromEntries(gaps.map((g) => [[g.season, g.crop, g.district], g]));
    peers.forEach((r, i) => {
      const v = views[i], g = gapOf[[r.season, r.crop, r.district]], where = `${r.season} ${r.crop} ${r.district}`;
      if (!g) return check("No benchmark for crop-season: stays on a valid view", v.title.length > 0 && v.list.length > 0, where);
      const ys = r.peer_yields_kg_ha.split(";"), want = [[r.district, g.yield_kg_ha], ...r.peers.split(";").map((p, j) => [p, ys[j]])];
      const shown = Object.fromEntries(v.list);
      check("Similar districts shown = model output", v.title === r.district && v.list.length === want.length && want.every(([p, y]) => shown[p] === `${fmt(y)} kg/ha`), where);
      check("Best similar district shown = model output", Number(r.best_peer_kg_ha) > Number(g.yield_kg_ha) ? v.note.includes(r.best_peer) && v.note.includes(fmt(r.best_peer_kg_ha)) : !v.note.includes("does best"), where);
      if (Number(g.gap_pct) > 0) check("Gap shown = processed table", v.summary.includes(`${Number(g.gap_pct)}%`) || v.summary.includes(`${Number(g.gap_pct).toFixed(1)}%`), `${where} ${g.gap_pct}`);
    });
    // 2. Estimates too small to trust must show a message, not a peer group.
    await open("#A/Maize/Bugesera/similar");
    for (const g of gaps.filter((g) => g.reliable === "False" && g.is_aggregate === "False").slice(0, 60)) {
      await js(`location.hash = ${JSON.stringify([g.season, g.crop, g.district, "similar"].map(encodeURIComponent).join("/"))}; new Promise((r) => setTimeout(r, 25))`);
      check("Unreliable estimate (< 200 ha) gives a message, no peers", await js(`!!document.querySelector("#pane-similar .empty") && !document.querySelector("#pane-similar .ranking")`), `${g.season} ${g.crop} ${g.district}`);
    }

    // 3. Bad links must still give a working page.
    for (const bad of ["#Z/Maize/Bugesera", "#A/Coffee/Bugesera", "#A/Maize/Nowhere", "#A/Maize/Bugesera/nothere", "#", "#////", "#A/%3Cscript%3Ealert(1)%3C%2Fscript%3E/Bugesera", "#A/Maize/__proto__", "#%", "?lang=xx"]) {
      const before = errors.length;
      await open(bad.startsWith("?") ? `&${bad.slice(1)}` : bad);
      check("Invalid link falls back to a valid view", errors.length === before && await js(`document.querySelectorAll("#map path").length >= 30 && document.getElementById("district-title")?.textContent.length > 0`), bad);
    }
    errors.length = 0;

    // 4. Features around the model.
    await open("&lang=rw#A/Maize/Bugesera/similar");
    check("Interface functions", await js(`document.documentElement.lang === "rw" && document.querySelector("#pane-similar .lead").textContent.startsWith("Uturere")`), "Kinyarwanda");
    await js(`localStorage.clear()`);
    await open("#A/Maize/Bugesera");
    await js(`(() => { const i = document.getElementById("map-search"); i.value = "musan"; i.dispatchEvent(new Event("change")); })()`);
    check("Interface functions", await js(`document.getElementById("district-title").textContent`) === "Musanze", "district search");
    const file = await js(`(async () => { let blob; const make = URL.createObjectURL; URL.createObjectURL = (b) => { blob = b; return make(b); };
      HTMLAnchorElement.prototype.click = () => {}; document.getElementById("sheet-csv").click(); return blob.text(); })()`);
    check("Interface functions", file.trim().split(/\r?\n/).length === 31, "CSV download has 30 districts");
    await open("#A/Maize/Bugesera/whatif");
    check("Interface functions", await js(`(() => { const i = document.querySelector("#pane-whatif input[type=range]"); i.value = i.max; i.dispatchEvent(new Event("input")); return document.querySelector("#result-slot .result-main").textContent; })()`).then((s) => s.startsWith("1,781")), "what-if slider");
    check("Interface functions", errors.length === 0, "script errors: " + errors.join("; "));
    const outside = requests.filter((u) => /^https?:/.test(u) && !u.startsWith(base) && !/^http:\/\/[abc]\.test:/.test(u));
    check("Interface functions", outside.length === 0, "third-party requests: " + outside.join(", "));

    // Screenshots for the documentation.
    await js(`localStorage.setItem("yieldgap-theme", "light"); localStorage.setItem("yieldgap-hint-done", "1")`);
    await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1.5, mobile: false });
    await open("#A/Maize/Bugesera"); await shot("app-summary.png");
    await open("#A/Maize/Bugesera/similar"); await shot("app-similar.png");
    await open("#A/Maize/Bugesera/whatif"); await shot("app-whatif.png");
    }
  } finally {
    ws.close(); child.kill(); server.close(); server.closeAllConnections?.();
    await new Promise((r) => setTimeout(r, 800));
    try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch { /* temp folder still in use */ }
  }
  result.areas = areas;
  if (outDir) fs.writeFileSync(path.join(outDir, `e2e-${mode}.json`), JSON.stringify(result, null, 1));
  let failed = 0;
  for (const [a, r] of Object.entries(areas)) { failed += r.cases - r.passed; console.log(`${r.passed}/${r.cases}  ${a}${r.failures.length ? "\n   - " + r.failures.slice(0, 5).join("\n   - ") : ""}`); }
  if (mode === "timing") console.log("view change ms", result.update_ms, "| page load ms", result.load_ms, "| JS heap MB", result.js_heap_mb);
  console.log(result.browser);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

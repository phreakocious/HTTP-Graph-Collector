import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Script, createContext } from "node:vm";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

// viewer/app.js is one big IIFE that touches the DOM as it evaluates, so
// booting it whole would need a full DOM. Lift out just the functions under
// test, straight from the shipped source, so tests can't drift from it.
const src = readFileSync(new URL("../viewer/app.js", import.meta.url), "utf-8");

// The vendored graphology build is the one the viewer runs on. Real graph
// semantics matter here: edges(a, b) returning both directions is a finding.
const require = createRequire(import.meta.url);
const Graph = require("../viewer/vendor/graphology.umd.min.js");

// Top-level functions in the IIFE are indented two spaces and end with
// "\n  }\n"; prototype methods end with "\n  };\n".
function extract(signature, end = "\n  }\n") {
  const start = src.indexOf(signature);
  assert.notEqual(start, -1, `could not find ${signature} in viewer/app.js`);
  const stop = src.indexOf(end, start);
  assert.notEqual(stop, -1, `could not find the end of ${signature}`);
  return src.slice(start, stop + end.length - 1);
}

// A vm context seeded with the module-level state the extracted functions
// reach for, plus the functions themselves. Tests read and write module
// state (fa2Worker, redirectNext, ...) through the returned context.
function sandbox(globals, signatures = []) {
  const ctx = createContext({ String, Number, Math, Set, Object, Array, Promise, Date, Graph, ...globals });
  const load = (sig) => new Script(extract(...(Array.isArray(sig) ? sig : [sig]))).runInContext(ctx);
  ["function escapeHtml(str) {", "function infoClickable(label, type, value) {",
    "function infoSection(title) {", "function infoBadge(text, color) {"].forEach(load);
  signatures.forEach(load);
  return ctx;
}

const el = () => ({ textContent: "", innerHTML: "", checked: false, style: {}, classList: { add() {}, remove() {} } });
const panel = () => ({ ...el(), querySelectorAll: () => [] });
const theme = { textMuted: "#888", accentYellow: "#ff0", red: "#f00", accentCyan: "#0ff", border: "#333" };
const HOSTILE = '<img src=x onerror="window.pwned=1">';

describe("escapeHtml", () => {
  const { escapeHtml } = sandbox({});

  it("escapes the double quote", () => {
    // The regression: createTextNode/innerHTML escaped & < > but NOT ", and
    // the output is interpolated into data-value="..." by infoClickable().
    assert.equal(escapeHtml('a"b'), "a&quot;b");
  });

  it("still escapes the markup characters", () => {
    assert.equal(escapeHtml("<b>"), "&lt;b&gt;");
    assert.equal(escapeHtml("a&b"), "a&amp;b");
    assert.equal(escapeHtml("a'b"), "a&#39;b");
  });

  it("leaves ordinary text alone", () => {
    // The other direction: over-escaping would mangle every label in the UI.
    assert.equal(escapeHtml("cdn.example.com/lib/v2.1/main.js"), "cdn.example.com/lib/v2.1/main.js");
  });

  it("accepts non-strings", () => {
    assert.equal(escapeHtml(404), "404");
  });
});

describe("infoClickable", () => {
  const { infoClickable } = sandbox({});

  it("keeps a hostile node key inside its attribute", () => {
    // A GEXF node key is attacker-controlled and lands in data-value.
    const key = 'x" data-injected="YES';
    const html = infoClickable("label", "domain", key);
    const attrs = html.match(/\s[a-z-]+="/g) || [];
    assert.equal(attrs.length, 3, `expected class/data-type/data-value only, got: ${html}`);
    assert.ok(!html.includes('data-injected="'), "the key broke out of its attribute");
  });

  it("escapes the label too", () => {
    assert.ok(infoClickable("<script>", "domain", "k").includes("&lt;script&gt;"));
  });
});

describe("showEdgeInfo", () => {
  it("escapes the endpoint node types", () => {
    // node_type is a GEXF-controlled string and was interpolated raw next to
    // the (escaped) infoClickable output.
    const g = new Graph();
    g.addNode("a", { node_type: HOSTILE, label: "a" });
    g.addNode("b", { node_type: "host", label: "b" });
    const e = g.addEdge("a", "b", { edge_type: "redirect", status_code: 302 });
    const ctx = sandbox(
      { graph: g, infoPanel: panel(), infoContent: el(), document: { getElementById: () => null }, theme },
      ["function showEdgeInfo(edgeKey) {"]
    );
    ctx.showEdgeInfo(e);
    const html = ctx.infoContent.innerHTML;
    assert.ok(!html.includes("<img"), html);
    assert.ok(html.includes(ctx.escapeHtml(HOSTILE)), "the type must still be shown, escaped");
  });
});

describe("showNodeInfo (resource)", () => {
  function resourceCtx() {
    const g = new Graph();
    g.addNode("h.example", { node_type: "host", label: "h.example" });
    g.addNode("h.example/a", {
      node_type: "resource", label: "/a", domain: "example.", status_code: 200,
      method: "GET", protocol: "https", request_type: "script", content_type: "text/html",
      bytes: 456, timestamp: 1700000000000, duration_ms: 123, visited: 7,
    });
    g.addNode("h.example/b", { node_type: "resource", label: "/b" });
    g.addEdge("h.example", "h.example/a");
    g.addEdge("h.example/a", "h.example/b", { edge_type: "redirect", status_code: HOSTILE });
    return sandbox(
      {
        graph: g, infoPanel: panel(), infoContent: el(), document: { getElementById: () => null }, theme,
        TYPE_COLORS: {}, ROLE_COLORS: {},
        redirectNext: { "h.example/a": "h.example/b" }, redirectPrev: { "h.example/b": "h.example/a" },
      },
      ["function getRedirectChain(nodeKey) {", "function infoAttrRows(attrs, shown) {", "function showNodeInfo(nodeKey) {"]
    );
  }

  it("shows what the collector recorded", () => {
    // The specialised resource branch used to bypass the generic renderer, so
    // method/protocol/type/content type/bytes/timestamp/duration/visited vanished.
    const ctx = resourceCtx();
    ctx.showNodeInfo("h.example/a");
    const html = ctx.infoContent.innerHTML;
    for (const v of ["GET", "https", "script", "text/html", "456", "1700000000000", "123", "7"]) {
      assert.ok(html.includes(">" + v + "<"), `missing ${v} in ${html}`);
    }
    assert.equal((html.match(/>200</g) || []).length, 1, "status shown once, not again by the generic rows");
  });

  it("escapes the redirect status in the chain", () => {
    const ctx = resourceCtx();
    ctx.showNodeInfo("h.example/a");
    const html = ctx.infoContent.innerHTML;
    assert.ok(!html.includes("<img"), html);
    assert.ok(html.includes("&lt;img"));
  });
});

describe("showNodeInfo (bundle)", () => {
  it("says how many resources a bundle collapses, in words, not its raw keys", () => {
    const g = new Graph();
    g.addNode("bundle:h.example", {
      node_type: "bundle", label: "h.example (42)", domain: "example.", bundleHost: "h.example", bundleCount: 42,
    });
    const ctx = sandbox({
      graph: g, infoPanel: panel(), infoContent: el(), document: { getElementById: () => null }, theme,
      TYPE_COLORS: {}, ROLE_COLORS: {},
    }, ["function infoAttrRows(attrs, shown) {", "function showNodeInfo(nodeKey) {"]);
    ctx.showNodeInfo("bundle:h.example");
    const html = ctx.infoContent.innerHTML;
    assert.ok(html.includes(">42 resources from h.example<"), html);
    assert.ok(!/bundleHost|bundleCount/.test(html), html);
  });
});

describe("initRenderer", () => {
  it("rebuilds the redirect index after resetting per-graph state", () => {
    // Regression: loadGexf and the IndexedDB restore built the index, then
    // called initRenderer, whose resetGraphState() emptied it again.
    const g = new Graph();
    g.addNode("a/x", { node_type: "resource" });
    g.addNode("b/y", { node_type: "resource" });
    g.addEdge("a/x", "b/y", { edge_type: "redirect", status_code: 301 });
    const ctx = sandbox(
      {
        graph: g, renderer: null, requestAnimationFrame: () => {},
        rebuildBundles: () => {}, updateHiddenCount: () => {},
        hiddenTypes: new Set(), hiddenDomains: new Set(), hiddenContentGroups: new Set(), manuallyHidden: new Set(),
        renderedSearchNodes: new Set(), renderedTypes: new Set(), renderedContentGroups: new Set(), renderedDomains: new Set(),
        expandedHosts: new Set(), showHiddenCb: el(), nodeList: el(), typeFiltersDiv: el(), contentFiltersDiv: el(), domainFiltersDiv: el(),
        redirectNext: {}, redirectPrev: {},
      },
      ["function resetGraphState() {", "function rebuildRedirectIndex() {", "function initRenderer(opts) {", "function getRedirectChain(nodeKey) {"]
    );
    ctx.initRenderer();
    // join: the chain array is from the vm realm and fails strict deep-equal on prototype alone
    assert.equal(ctx.getRedirectChain("a/x").join(","), "a/x,b/y");
  });
});

describe("startFA2 worker ownership", () => {
  const fakeWorker = () => ({
    terminated: false, posted: [],
    terminate() { this.terminated = true; },
    postMessage(m) { this.posted.push(m); },
  });
  const tick = () => new Promise((r) => setTimeout(r, 0));

  // createFA2Worker() awaits two fetches; here each call hands back a promise
  // the test resolves by hand, so Start/Stop can interleave with it.
  function deferred(globals = {}) {
    const pending = [];
    const ctx = sandbox(
      {
        fa2Running: false, graph: {}, fa2Settings: { scalingRatio: 1 }, fa2Generation: 0, fa2Idle: false, fa2FrameId: null,
        fa2Worker: null, fa2WorkerPromise: null, fa2WorkerBlobUrl: null, fa2UseWorker: false, fa2NodeKeys: null, fa2LayoutGraph: null,
        fa2Iters: 5, fa2SettleThreshold: 0.5, renderer: null,
        btnFA2: el(), fa2SettingsDiv: el(), fa2ModeLabel: el(),
        readFA2Settings() {}, initFA2Settings() {}, saveGraph() {}, cancelAnimationFrame() {}, runFA2Sync() {},
        buildLayoutGraph: () => ({ order: 1, forEachNode() {}, export: () => ({}) }),
        createFA2Worker: () => new Promise((resolve) => pending.push(resolve)),
        URL: { revokeObjectURL() {} },
        ...globals,
      },
      ["async function startFA2() {", "function stopFA2() {", "function killFA2Worker() {"]
    );
    return { ctx, resolveNext: (w) => pending.shift()(w) };
  }

  it("Start-Stop-Start hands the worker to the second start alive", async () => {
    // Both starts await the same promise. The first, now stale, used to
    // terminate the worker; the second then claimed the corpse and posted
    // init into it: UI says running, no positions ever arrive.
    const { ctx, resolveNext } = deferred();
    const w = fakeWorker();
    ctx.startFA2(); ctx.stopFA2(); ctx.startFA2();
    resolveNext(w); await tick();
    assert.equal(ctx.fa2Running, true);
    assert.equal(ctx.fa2Worker, w);
    assert.equal(w.terminated, false, "the losing start must not terminate the worker the winner claims");
    assert.equal(w.posted[0] && w.posted[0].type, "init");
  });

  it("a restart during the fetch disposes of the superseded worker and claims the new one", async () => {
    const { ctx, resolveNext } = deferred();
    const w1 = fakeWorker(), w2 = fakeWorker();
    ctx.startFA2();
    ctx.stopFA2(); ctx.killFA2Worker(); ctx.startFA2(); // what restartFA2IfRunning() does
    resolveNext(w1); resolveNext(w2); await tick();
    assert.equal(ctx.fa2Worker, w2);
    assert.equal(w2.terminated, false);
    assert.equal(w1.terminated, true, "nobody will ever claim w1; it must not leak");
  });

  it("a start stopped before its worker arrives parks it for the next start", async () => {
    const { ctx, resolveNext } = deferred();
    const w = fakeWorker();
    ctx.startFA2(); ctx.stopFA2();
    resolveNext(w); await tick();
    assert.equal(ctx.fa2Worker, null);
    assert.equal(w.terminated, false);
    ctx.startFA2(); await tick();
    assert.equal(ctx.fa2Worker, w, "the parked worker is reused, not rebuilt");
    ctx.killFA2Worker();
    assert.equal(w.terminated, true);
  });

  it("a ready that lands after Stop does not start the worker", async () => {
    // The worker had init; Stop ran before its ready reached the page. The
    // unguarded handler then posted start: layout running behind a UI that
    // said stopped.
    const { ctx, resolveNext } = deferred();
    const w = fakeWorker();
    ctx.startFA2(); resolveNext(w); await tick();
    ctx.stopFA2();
    w.onmessage({ data: { type: "ready", gen: w.posted[0].gen } });
    assert.deepEqual(w.posted.map((m) => m.type), ["init", "stop"]);
    assert.equal(ctx.fa2Running, false);
  });

  it("a ready for the current run starts it", async () => {
    // The other direction: a guard that never matched would park every run at init.
    const { ctx, resolveNext } = deferred();
    const w = fakeWorker();
    ctx.startFA2(); resolveNext(w); await tick();
    w.onmessage({ data: { type: "ready", gen: w.posted[0].gen } });
    assert.deepEqual(w.posted.map((m) => m.type), ["init", "start"]);
  });

  it("a reused worker's stale ready is dropped and the current one starts it", async () => {
    const { ctx, resolveNext } = deferred();
    const w = fakeWorker();
    ctx.startFA2(); resolveNext(w); await tick();
    ctx.stopFA2(); ctx.startFA2(); // same worker, no fetch to await
    assert.deepEqual(w.posted.map((m) => m.type), ["init", "stop", "init"]);
    assert.notEqual(w.posted[0].gen, w.posted[2].gen);
    w.onmessage({ data: { type: "ready", gen: w.posted[0].gen } });
    assert.equal(w.posted.length, 3, "the first run's ready must not start the second");
    w.onmessage({ data: { type: "ready", gen: w.posted[2].gen } });
    assert.equal(w.posted[3].type, "start");
  });

  // Each positions message used to merge, then refresh() the whole graph: 53 ms
  // at 11K nodes against a 25 ms worker tick, so messages queued without bound.
  describe("positions", () => {
    async function running() {
      const g = new Graph();
      g.addNode("a", { x: 0, y: 0 }); g.addNode("b", { x: 0, y: 0 });
      const frames = [], log = [];
      const { ctx, resolveNext } = deferred({
        graph: g, fa2LatestPositions: null,
        renderer: { refresh: () => log.push("refresh") },
        requestAnimationFrame: (f) => frames.push(f),
        buildLayoutGraph: () => ({ order: 2, forEachNode: (f) => ["a", "b"].forEach((k) => f(k)), export: () => ({}) }),
      });
      const w = fakeWorker();
      ctx.startFA2(); resolveNext(w); await tick();
      const send = (...xy) => w.onmessage({ data: { type: "positions", gen: w.posted[0].gen, buffer: new Float64Array(xy).buffer } });
      return { g, ctx, frames, log, send };
    }

    it("are applied in a frame, the newest only, with no whole-graph refresh", async () => {
      const { g, frames, log, send } = await running();
      send(1, 1, 2, 2); send(3, 3, 4, 4);
      assert.equal(frames.length, 1, "one frame for any number of messages");
      frames[0]();
      assert.deepEqual([g.getNodeAttribute("a", "x"), g.getNodeAttribute("b", "y")], [3, 4]);
      assert.deepEqual(log, [], "each moved node already refreshes itself in sigma");
    });

    it("received before Stop are not applied after it", async () => {
      const { g, ctx, frames, send } = await running();
      send(1, 1, 2, 2); ctx.stopFA2();
      frames.forEach((f) => f());
      assert.equal(g.getNodeAttribute("a", "x"), 0);
    });

    it("on the main thread move nodes with no whole-graph refresh", () => {
      const log = [];
      const ctx = sandbox({
        fa2Running: true, fa2UseWorker: false, fa2LayoutGraph: {}, fa2Iters: 1, fa2Settings: { multiFocal: false }, fa2FrameId: null,
        readFA2Settings() {}, graphologyLibrary: { layoutForceAtlas2: { assign: () => log.push("assign") } },
        applyLayoutPositions: () => log.push("apply"), renderer: { refresh: () => log.push("refresh") },
        requestAnimationFrame: () => 7,
      }, ["function runFA2Sync() {"]);
      ctx.runFA2Sync();
      assert.deepEqual(log, ["assign", "apply"]);
      assert.equal(ctx.fa2FrameId, 7);
    });
  });
});

// Hosts with three plain resources each; each collapses on its own. The
// sandbox gets rebuildBundles and what it calls, plus whatever a test adds.
function hostsGraph(hosts = ["h1", "h2"], globals = {}, signatures = []) {
  const g = new Graph();
  g.addNode("client:localhost", { node_type: "client" });
  for (const h of hosts) {
    g.addNode(h, { node_type: "host", domain: h + ".", x: 0, y: 0, color: "#fff" });
    for (const p of ["a", "b", "c"]) {
      g.addNode(h + "/" + p, { node_type: "resource", domain: h + "." });
      g.addEdge(h, h + "/" + p);
    }
  }
  const ctx = sandbox(
    { graph: g, renderer: null, sigmaDetached: false, expandedHosts: new Set(), bundlePositions: {}, bundledResources: new Set(), bundleEnabled: true, originalSizes: {}, parseDomain: (h) => h + ".", ...globals },
    ["function accumulateEdge(g, srcId, dstId, attrs, undirected) {", "function hostOfResource(resourceId) {",
      "function shouldExtract(resourceId, hostId) {", "function withSigmaDetached(fn) {", "function rebuildBundles() {",
      "function regroupBundles() {", ...signatures]
  );
  return { g, ctx };
}

describe("rebuildBundles", () => {
  it("detaches sigma while it drops and re-forms the bundles, and reattaches even on a throw", () => {
    // sigma 3.0.2 re-indexes the whole graph for every dropped edge or node:
    // with it listening, this drop took 1.7 s per live flush at 2751 nodes.
    // Each projected edge it re-forms was a sigma refresh too: ~60000 per
    // flush at 30751 nodes.
    const log = [];
    const renderer = {
      unbindGraphHandlers: () => log.push("unbind"), bindGraphHandlers: () => log.push("bind"),
      removeEdge: () => log.push("removeEdge"), removeNode: (k) => log.push("removeNode " + k),
    };
    const { g, ctx } = hostsGraph(["h1"], { renderer });
    g.on("nodeDropped", (e) => log.push("dropped " + e.key));
    g.on("nodeAdded", (e) => log.push("added " + e.key));
    ctx.rebuildBundles(); // forms bundle:h1
    log.length = 0;
    ctx.rebuildBundles(); // drops it, then forms it again
    assert.deepEqual(log, ["unbind", "removeEdge", "removeNode bundle:h1", "dropped bundle:h1", "added bundle:h1", "bind"]);

    log.length = 0;
    ctx.withSigmaDetached(() => ctx.rebuildBundles()); // nested: one unbind, one bind
    assert.deepEqual(log.filter((l) => l === "unbind" || l === "bind"), ["unbind", "bind"]);

    renderer.removeNode = () => { throw new Error("boom"); };
    log.length = 0;
    assert.throws(() => ctx.rebuildBundles(), /boom/);
    assert.equal(log[log.length - 1], "bind");
  });

  it("keeps a redirect between two collapsed hosts, with its direction and type", () => {
    // The redirect h1/a → h2/a has a bundled resource at BOTH ends; the old
    // neighbor walk skipped it, so the only relationship between the hosts
    // vanished from the visible graph.
    const { g, ctx } = hostsGraph();
    g.addEdge("h1/a", "h2/a", { edge_type: "redirect", status_code: 302, weight: 1 });
    g.addEdge("client:localhost", "h1/b", { weight: 3 });
    g.addEdge("client:localhost", "h1/c", { weight: 2 });
    ctx.rebuildBundles();
    assert.equal(ctx.bundledResources.size, 6);

    const e = g.edge("bundle:h1", "bundle:h2");
    assert.ok(e, "cross-bundle redirect must survive projection");
    assert.equal(g.getEdgeAttribute(e, "edge_type"), "redirect");
    assert.equal(g.getEdgeAttribute(e, "status_code"), 302);
    assert.ok(!g.edge("bundle:h2", "bundle:h1"), "direction must be preserved");

    // client → resource projects as client → bundle, not bundle → client, weights summed
    const c = g.edge("client:localhost", "bundle:h1");
    assert.ok(c);
    assert.equal(g.getEdgeAttribute(c, "weight"), 5);
    assert.ok(!g.edge("bundle:h1", "client:localhost"));

    // host → its own bundle comes from the first pass only, not doubled by projection
    assert.equal(g.getEdgeAttribute(g.edge("h1", "bundle:h1"), "weight"), 3);
  });

  it("keeps redirect metadata when plain and redirect edges share a projection, in either order", () => {
    // The first member to project used to own every attribute: a redirect
    // visited after a plain edge counted toward the weight but lost its type.
    const plain = ["h1/a", "h2/a", { weight: 2 }];
    const redirect = ["h1/b", "h2/b", { edge_type: "redirect", status_code: 302, weight: 3 }];
    for (const order of [[plain, redirect], [redirect, plain]]) {
      const { g, ctx } = hostsGraph();
      order.forEach((e) => g.addEdge(...e));
      ctx.rebuildBundles();
      assert.deepEqual({ ...g.getEdgeAttributes(g.edge("bundle:h1", "bundle:h2")) },
        { weight: 5, edge_type: "redirect", status_code: 302 });
    }
  });

  it("reports whether the collapsed set changed", () => {
    const { g, ctx } = hostsGraph(["h1", "h2", "h3"]);
    g.addEdge("h1/a", "h2/a");
    assert.equal(ctx.rebuildBundles(), true, "first pass collapses everything");
    assert.equal(ctx.rebuildBundles(), false, "nothing moved");
    // h1/a now touches two external hosts: extracted, and the two plain
    // resources left on h1 are too few for a bundle.
    g.addEdge("h1/a", "h3/a");
    assert.equal(ctx.rebuildBundles(), true);
    assert.ok(!g.hasNode("bundle:h1"));
    ctx.bundleEnabled = false;
    assert.equal(ctx.rebuildBundles(), true, "disabling drops every bundle");
    assert.equal(ctx.rebuildBundles(), false);
  });
});

describe("foldParallelEdges", () => {
  const ctx = sandbox({ LiveGraphBuilder: { prototype: {} } },
    ["function accumulateEdge(g, srcId, dstId, attrs, undirected) {", "function foldParallelEdges(g) {",
      ["LiveGraphBuilder.prototype.addEdge = function (srcId, dstId, attrs) {", "\n  };\n"]]);

  it("folds a parsed multigraph into one weighted edge per pair", () => {
    // The GEXF parser returns multi:true on the first parallel edge, and
    // graph.edge() -- rebuildBundles, live addEdge -- throws on multigraphs.
    const m = new Graph({ multi: true });
    m.addNode("a", { node_type: "resource" });
    m.addNode("b", { node_type: "resource" });
    m.addEdge("a", "b", { weight: 2 });
    m.addEdge("a", "b", { edge_type: "redirect", status_code: 302 });
    m.addEdge("b", "a", { weight: 4 });
    const g = ctx.foldParallelEdges(m);
    assert.equal(g.multi, false);
    assert.equal(g.size, 2);
    assert.equal(g.getNodeAttribute("a", "node_type"), "resource");
    assert.deepEqual({ ...g.getEdgeAttributes(g.edge("a", "b")) }, { weight: 3, edge_type: "redirect", status_code: 302 });
    assert.equal(g.getEdgeAttribute(g.edge("b", "a"), "weight"), 4);
    // live records can append to the loaded graph afterwards
    ctx.LiveGraphBuilder.prototype.addEdge.call({ graph: g }, "a", "b");
    assert.equal(g.getEdgeAttribute(g.edge("a", "b"), "weight"), 4);
  });

  it("returns a simple graph untouched", () => {
    const g = new Graph();
    g.addNode("a");
    assert.equal(ctx.foldParallelEdges(g), g);
  });

  it("keeps each edge's orientation in a mixed file", () => {
    // Parallel edges anywhere in a mixed file used to turn every undirected
    // edge in it directed, and that topology is what a later export wrote.
    const m = new Graph({ multi: true });
    for (const k of ["a", "b", "c"]) m.addNode(k);
    m.addDirectedEdge("a", "b", { weight: 1 });
    m.addDirectedEdge("a", "b", { weight: 2 });
    m.addUndirectedEdge("a", "b", { weight: 5 });
    m.addUndirectedEdge("b", "c", { weight: 3 });
    const g = ctx.foldParallelEdges(m);
    assert.equal(g.type, "mixed");
    assert.equal(g.directedSize, 1);
    assert.equal(g.undirectedSize, 2);
    assert.equal(g.getEdgeAttribute(g.directedEdge("a", "b"), "weight"), 3);
    assert.equal(g.getEdgeAttribute(g.undirectedEdge("a", "b"), "weight"), 5, "directed and undirected a-b stay apart");
    assert.equal(g.getEdgeAttribute(g.undirectedEdge("c", "b"), "weight"), 3);
  });

  it("keeps an undirected file undirected, and live records still append to it", () => {
    const m = new Graph({ multi: true, type: "undirected" });
    m.addNode("a"); m.addNode("b");
    m.addEdge("a", "b", { weight: 1 });
    m.addEdge("b", "a", { weight: 2 });
    const g = ctx.foldParallelEdges(m);
    assert.equal(g.type, "undirected");
    assert.equal(g.size, 1);
    assert.equal(g.getEdgeAttribute(g.edge("a", "b"), "weight"), 3);
    ctx.LiveGraphBuilder.prototype.addEdge.call({ graph: g }, "b", "a");
    assert.equal(g.getEdgeAttribute(g.edge("a", "b"), "weight"), 4);
  });
});

describe("scheduleLiveRefresh", () => {
  function flush(graphGrew) {
    const calls = [];
    let fire;
    const ctx = sandbox({
      liveRefreshTimer: null, graphGrew, renderer: null, fa2Idle: true, fa2Running: false,
      rebuildBundles: () => { calls.push("rebuildBundles"); return false; }, // no membership change
      restartFA2IfRunning: () => calls.push("restartFA2IfRunning"), pendingRecords: [], withSigmaDetached: (fn) => fn(), lastFlushMs: 0,
      updateStats() {}, showGraphControls() {}, scheduleSave() {}, setTimeout: (fn) => { fire = fn; return 1; }, clearTimeout() {},
    }, ["function scheduleLiveRefresh() {", "function flushLive() {"]);
    ctx.scheduleLiveRefresh();
    fire();
    return calls;
  }

  it("rebuilds bundles when a record added an edge but no node", () => {
    // A redirect between two already-collapsed resources: the original edge
    // is hidden inside the bundles and only the projection can show it.
    assert.deepEqual(flush(false), ["rebuildBundles"]);
  });

  it("wakes the layout only for new visible nodes", () => {
    assert.deepEqual(flush(true), ["rebuildBundles", "restartFA2IfRunning"]);
  });

  it("restarts the layout when a record dissolves a bundle without adding a node", () => {
    // Real rebuildBundles here. A redirect between two existing resources
    // gives h1/a a second external host, so it leaves its bundle, and the
    // two plain resources left are too few: the bundle node is dropped. The
    // running layout's node list still names it, so its next positions
    // batch would throw unless the layout is rebuilt.
    const calls = [];
    let fire;
    const { g, ctx } = hostsGraph(["h1", "h2", "h3"], {
      liveRefreshTimer: null, graphGrew: false, renderer: null, fa2Idle: false, fa2Running: true,
      restartFA2IfRunning: () => calls.push("restartFA2IfRunning"), updateStats() {}, showGraphControls() {}, scheduleSave() {},
      setTimeout: (fn) => { fire = fn; return 1; }, clearTimeout() {}, pendingRecords: [], lastFlushMs: 0,
    }, ["function scheduleLiveRefresh() {", "function flushLive() {"]);
    g.addEdge("h1/a", "h2/a");
    ctx.rebuildBundles();
    assert.ok(g.hasNode("bundle:h1"));

    g.addEdge("h1/a", "h3/a", { edge_type: "redirect", status_code: 302, weight: 1 }); // what processRecord adds
    ctx.scheduleLiveRefresh(); fire();
    assert.ok(!g.hasNode("bundle:h1"));
    assert.deepEqual(calls, ["restartFA2IfRunning"]);

    // More traffic on an existing edge moves nothing: no restart.
    g.setEdgeAttribute(g.edge("h1/a", "h3/a"), "weight", 2);
    ctx.scheduleLiveRefresh(); fire();
    assert.deepEqual(calls, ["restartFA2IfRunning"]);
  });

  it("adds queued records only in the flush, with sigma detached, then refreshes once", () => {
    // With sigma listening, each record cost a whole-graph process() on the
    // next frame: 18 x 72 ms in 3 s at 30751 nodes.
    const log = [];
    let fire;
    const renderer = {
      unbindGraphHandlers: () => log.push("unbind"), bindGraphHandlers: () => log.push("bind"),
      removeEdge() {}, removeNode() {}, refresh: () => log.push("refresh"),
    };
    const { g, ctx } = hostsGraph(["h1"], {
      renderer, liveRefreshTimer: null, graphGrew: false, fa2Idle: true, fa2Running: false, pendingRecords: [], lastFlushMs: 0,
      liveBuilder: { processRecord: (r) => { log.push("record " + r.url); g.mergeNode(r.url.slice(8), { node_type: "resource" }); } },
      isNodeHidden: () => false, URL, restartFA2IfRunning: () => log.push("restart layout"), updateStats() {}, showGraphControls() {}, scheduleSave() {},
      setupSearch() {}, setupTypeFilters() {}, setupContentFilters() {}, setupDomainFilters() {},
      setTimeout: (fn) => { fire = fn; return 1; }, clearTimeout() {}, console: { warn() {} },
    }, ["function scheduleLiveRefresh() {", "function flushLive() {"]);
    ctx.pendingRecords.push({ url: "https://h1/d" }, { url: "https://h1/e" });
    ctx.scheduleLiveRefresh();
    assert.deepEqual(log, [], "nothing reaches the graph before the flush");
    fire();
    assert.deepEqual(log, ["unbind", "record https://h1/d", "record https://h1/e", "bind", "refresh", "restart layout"]);
    assert.equal(ctx.pendingRecords.length, 0);

    // A record that throws costs itself: the rest apply, and sigma is
    // reattached and refreshed after the detached changes.
    log.length = 0;
    const good = ctx.liveBuilder.processRecord;
    ctx.liveBuilder.processRecord = (r) => { if (!r) throw new TypeError("null record"); good(r); };
    ctx.pendingRecords.push(null, { url: "https://h1/f" });
    ctx.scheduleLiveRefresh(); fire();
    assert.deepEqual(log, ["unbind", "record https://h1/f", "bind", "refresh", "restart layout"]);
  });

  it("waits 4x the last flush's cost before the next, and never under 100 ms", () => {
    // A flush costs time in proportion to the whole graph: on a 100 ms timer
    // a 200 ms flush ran back to back and kept the page busy 66% of the time.
    const delays = [];
    let fire, clock = 0;
    const ctx = sandbox({
      liveRefreshTimer: null, graphGrew: false, renderer: null, fa2Idle: false, fa2Running: false, pendingRecords: [], lastFlushMs: 0,
      rebuildBundles: () => false, withSigmaDetached: (fn) => fn(), restartFA2IfRunning() {}, updateStats() {}, showGraphControls() {},
      scheduleSave() {}, Date: { now: () => (clock += 250) }, // each flush reads the clock twice: 250 ms
      setTimeout: (fn, ms) => { fire = fn; delays.push(ms); return 1; }, clearTimeout() {},
    }, ["function scheduleLiveRefresh() {", "function flushLive() {"]);
    ctx.scheduleLiveRefresh(); fire();
    ctx.scheduleLiveRefresh();
    assert.deepEqual(delays, [100, 1000]);
  });
});

describe("LiveGraphBuilder.addEdge", () => {
  function builder() {
    const g = new Graph();
    g.addNode("a");
    g.addNode("b");
    const ctx = sandbox({ LiveGraphBuilder: { prototype: {} } },
      ["function accumulateEdge(g, srcId, dstId, attrs, undirected) {",
        ["LiveGraphBuilder.prototype.addEdge = function (srcId, dstId, attrs) {", "\n  };\n"]]);
    const add = (s, d, attrs) => ctx.LiveGraphBuilder.prototype.addEdge.call({ graph: g }, s, d, attrs);
    const weight = (s, d) => g.getEdgeAttribute(g.edge(s, d), "weight");
    return { g, add, weight };
  }

  it("increments the edge in the requested direction when both directions exist", () => {
    // Regression: edges(src, dst) returns both directions and listed the
    // reverse edge first, so b→a traffic bumped a→b.
    const { g, add, weight } = builder();
    g.addEdge("a", "b", { weight: 10 });
    g.addEdge("b", "a", { weight: 20 });
    add("b", "a");
    assert.equal(weight("a", "b"), 10);
    assert.equal(weight("b", "a"), 21);
    add("a", "b");
    assert.equal(weight("a", "b"), 11);
    assert.equal(weight("b", "a"), 21);
  });

  it("creates, then counts, in either insertion order", () => {
    const { g, add, weight } = builder();
    add("b", "a", { edge_type: "redirect", status_code: 302 });
    add("a", "b");
    add("b", "a");
    add("b", "a");
    assert.equal(weight("b", "a"), 3);
    assert.equal(weight("a", "b"), 1);
    assert.equal(g.getEdgeAttribute(g.edge("b", "a"), "edge_type"), "redirect");
    assert.equal(g.getEdgeAttribute(g.edge("a", "b"), "edge_type"), undefined);
  });

  it("types an existing edge when a redirect is seen on it, first value wins", () => {
    const { g, add } = builder();
    add("a", "b");
    add("a", "b", { edge_type: "redirect", status_code: 302 });
    add("a", "b", { edge_type: "redirect", status_code: 301 });
    assert.equal(g.getEdgeAttribute(g.edge("a", "b"), "edge_type"), "redirect");
    assert.equal(g.getEdgeAttribute(g.edge("a", "b"), "status_code"), 302);
  });
});

describe("setupContentFilters", () => {
  function ctxFor(g) {
    const section = { style: { display: "none" } };
    const ctx = sandbox(
      {
        graph: g, renderedContentGroups: new Set(), hiddenContentGroups: new Set(), renderer: null,
        classifyContent: (ct) => ct.split("/")[0],
        contentFiltersDiv: { appendChild() {}, querySelectorAll: () => [] },
        document: {
          createDocumentFragment: () => ({ appendChild() {} }),
          createElement: () => ({ appendChild() {}, addEventListener() {}, dataset: {}, style: {} }),
          createTextNode: () => ({}),
          getElementById: () => section,
        },
      },
      ["function setupContentFilters() {"]
    );
    return { ctx, section };
  }

  it("stays visible on a refresh that adds no new group", () => {
    // Regression: "no new checkbox this call" was read as "no filters exist".
    const g = new Graph();
    g.addNode("h/x.js", { node_type: "resource", content_type: "application/javascript" });
    const { ctx, section } = ctxFor(g);
    ctx.setupContentFilters();
    assert.equal(section.style.display, "");
    ctx.setupContentFilters(); // the next live refresh, same groups
    assert.equal(section.style.display, "", "an existing filter must keep its section visible");
  });

  it("hides when the graph has no content types", () => {
    const g = new Graph();
    g.addNode("h", { node_type: "host" });
    const { ctx, section } = ctxFor(g);
    section.style.display = "";
    ctx.setupContentFilters();
    assert.equal(section.style.display, "none");
  });
});

describe("buildLayoutGraph", () => {
  it("carries domain into the layout graph so Multi-Focal has something to pull on", () => {
    // Both the worker and the sync path branch on a.domain; without it the
    // Multi-Focal checkbox changed a setting and nothing else.
    const g = new Graph();
    g.addNode("h", { x: 1, y: 2, size: 3, domain: "example.com." });
    const ctx = sandbox({ graph: g, isNodeHidden: () => false, getVisualSize: () => 1 }, ["function buildLayoutGraph() {"]);
    const lg = ctx.buildLayoutGraph();
    assert.equal(lg.getNodeAttribute("h", "domain"), "example.com.");
  });
});

describe("toRGBA", () => {
  const ctx = (bgPage) => sandbox({ parseInt, theme: { bgPage, accentViolet: "#ffffff" } },
    ["function parseRGB(col) {", "function toRGBA(col, alpha) {"]);

  it("blends toward the bg-page token, not a hard-coded ground", () => {
    // It used to mix toward a literal rgb(13, 2, 33), so retheming the page
    // left every dimmed node and edge tinted with the old background.
    assert.equal(ctx("#102030").toRGBA("#ffffff", 0), "rgb(16,32,48)");
    assert.equal(ctx("#000000").toRGBA("rgb(200, 100, 50)", 0.5), "rgb(100,50,25)");
  });

  it("falls back to the violet token for a color it cannot parse", () => {
    assert.equal(ctx("#000000").toRGBA("#888", 1), "rgb(255,255,255)");
  });
});

describe("live connection", () => {
  // connectLive and disconnectLive with a stub chrome.runtime and timers run
  // by hand. Like Chrome, a port fires no onDisconnect on the side that
  // called disconnect().
  function live({ runtime = true, hostname = "nullphase.net" } = {}) {
    const timers = new Map();
    let nextTimer = 1;
    const ports = [];
    const flushed = [];
    const btnLive = { textContent: "", classList: { on: false, toggle(_c, on) { this.on = on; } } };
    const liveStatus = { textContent: "", className: "", children: [], appendChild(c) { this.children.push(c); } };
    const ctx = sandbox({
      liveStatus, btnLive, location: { hostname },
      document: { createElement: () => ({}) },
      localStorage: { setItem() {} },
      setTimeout: (fn) => { timers.set(nextTimer, fn); return nextTimer++; },
      clearTimeout: (id) => timers.delete(id),
      chrome: runtime ? { runtime: { connect() {
        const p = { msg: [], disc: [], onMessage: { addListener: (f) => p.msg.push(f) },
          onDisconnect: { addListener: (f) => p.disc.push(f) }, disconnect() {}, close() { p.disc.forEach((f) => f()); } };
        ports.push(p);
        return p;
      } } } : {},
      graph: new Graph(), renderer: {}, LiveGraphBuilder: function () {},
      buildInvestigationIndexes() {}, stopFA2() {}, killFA2Worker() {}, startKeepAlive() {}, stopKeepAlive() {},
      initRenderer() {}, scheduleLiveRefresh() {}, updateEmptyState() {}, dropClearedGraph() {},
      liveState: "off", liveReconnects: 0, liveSettleTimer: null, livePort: null, liveMode: false,
      liveRefreshTimer: null, STORE_URL: "https://store.example/x", pendingRecords: [], lastFlushMs: 0,
      flushLive() { flushed.push(ctx.pendingRecords.length); ctx.liveRefreshTimer = null; },
    }, ["function liveOpen() {", "function setLive(state, text) {",
      "function connectLive(extId, retry) {", "function disconnectLive() {"]);
    // Let time pass: run the timers queued so far; ones they queue wait.
    const tick = () => { const due = [...timers.values()]; timers.clear(); due.forEach((f) => f()); };
    return { ctx, ports, btnLive, liveStatus, tick, flushed };
  }
  const ID = "abcdefghijklmnopabcdefghijklmnop";

  it("says Connected only once the port has stayed open, and Disconnect resets both", () => {
    const t = live();
    t.ctx.connectLive(ID);
    assert.equal(t.liveStatus.textContent, "Connecting…");
    assert.equal(t.btnLive.textContent, "Disconnect");
    t.tick();
    assert.equal(t.liveStatus.textContent, "Connected");
    // Load GEXF and Clear call disconnectLive. It used to close the port and
    // leave a green "Connected" beside a Disconnect button that connected.
    t.ctx.disconnectLive();
    assert.equal(t.liveStatus.textContent, "Disconnected");
    assert.equal(t.btnLive.textContent, "Connect");
    assert.equal(t.btnLive.classList.on, false);
  });

  it("queues a record for the flush, and a disconnect flushes what is queued", () => {
    // Load GEXF and Clear disconnect first: records already received belong
    // in the graph they leave behind, which an Undo brings back.
    const t = live();
    t.ctx.connectLive(ID);
    t.ports[0].msg.forEach((f) => f({ url: "https://h1/a" }));
    assert.equal(t.ctx.pendingRecords.length, 1);
    assert.equal(t.ctx.graph.order, 0, "the port handler itself adds nothing");
    t.ctx.liveRefreshTimer = 9; // what scheduleLiveRefresh leaves
    t.ctx.disconnectLive();
    assert.deepEqual(t.flushed, [1]);
    t.ctx.disconnectLive();
    assert.deepEqual(t.flushed, [1], "nothing queued: no flush");
  });

  it("forgets the last flush's cost on a disconnect", () => {
    // After Clear or Load following a big live session, the next connect's
    // first records would otherwise wait 4x the old graph's flush cost.
    const t = live();
    t.ctx.lastFlushMs = 900;
    t.ctx.disconnectLive();
    assert.equal(t.ctx.lastFlushMs, 0);
  });

  it("does not retry an extension that never answered, and says why in words", () => {
    const t = live();
    t.ctx.connectLive(ID);
    t.ports[0].close();
    t.tick();
    assert.equal(t.ports.length, 1);
    assert.equal(t.liveStatus.className, "error");
    assert.match(t.liveStatus.textContent, /^No extension answered at this ID/);
    assert.equal(t.btnLive.textContent, "Connect");
  });

  it("retries a port that drops after connecting five times, then gives up in words", () => {
    const t = live();
    t.ctx.connectLive(ID);
    t.tick();
    t.ports[0].close();
    assert.equal(t.liveStatus.textContent, "Reconnecting (1/5)…");
    // Each retry finds nothing: Chrome closes the port before a second passes.
    for (let i = 0; i < 5; i++) { t.tick(); t.ports[t.ports.length - 1].close(); }
    t.tick();
    assert.equal(t.ports.length, 6);
    assert.equal(t.liveStatus.textContent, "The extension stopped answering. Press Connect to try again.");
    assert.equal(t.btnLive.textContent, "Connect");
  });

  it("without chrome.runtime, says the extension is missing and links the store", () => {
    const t = live({ runtime: false });
    t.ctx.connectLive(ID);
    assert.match(t.liveStatus.textContent, /not installed in this browser/);
    assert.equal(t.liveStatus.children[0].href, "https://store.example/x");
    const l = live({ runtime: false, hostname: "localhost" });
    l.ctx.connectLive(ID);
    assert.match(l.liveStatus.textContent, /load the extension unpacked from dist\//);
  });
});

describe("loadGexf", () => {
  it("leaves the current graph and live session alone when a file does not parse, and says so", () => {
    const calls = [];
    const current = new Graph();
    const fileStatus = { textContent: "" };
    const ctx = sandbox({
      fileStatus, graph: current, console: { warn() {} },
      graphologyLibrary: { gexf: { parse() { throw new TypeError("Cannot read properties of undefined"); } } },
      foldParallelEdges: (g) => g, disconnectLive: () => calls.push("disconnectLive"),
      stopFA2: () => calls.push("stopFA2"), killFA2Worker: () => calls.push("killFA2Worker"),
    }, ["function loadGexf(xmlString, name) {"]);
    ctx.loadGexf("not a graph at all", "sample.gexf");
    // It used to disconnect first, then throw uncaught: a blank screen and a
    // live session ended with the status still saying Connected.
    assert.deepEqual(calls, []);
    assert.equal(ctx.graph, current);
    assert.equal(fileStatus.textContent, "Could not read sample.gexf: not a GEXF file.");
  });
});

describe("updateStats", () => {
  // client -> host -> 4 resources, the 4 collapsed into a bundle the way
  // rebuildBundles draws it: the bundle node, host -> bundle, and the
  // client's edges projected onto the bundle.
  function stats(hidden = new Set(), saveFailed = false) {
    const g = new Graph({ type: "mixed" });
    g.addNode("localhost", { node_type: "client" });
    g.addNode("h", { node_type: "host" });
    g.addEdge("localhost", "h");
    const bundled = new Set();
    for (let i = 0; i < 4; i++) {
      g.addNode("h/r" + i, { node_type: "resource" });
      g.addEdge("h", "h/r" + i);
      g.addEdge("localhost", "h/r" + i);
      bundled.add("h/r" + i);
    }
    g.addNode("bundle:h", { node_type: "bundle" });
    g.addEdge("h", "bundle:h");
    g.addEdge("localhost", "bundle:h");
    const graphStats = { textContent: "" };
    const ctx = sandbox({
      graph: g, graphStats, bundledResources: bundled, saveFailed,
      isNodeHidden: (key) => bundled.has(key) || hidden.has(key),
    }, ["function updateStats() {"]);
    ctx.updateStats();
    return graphStats.textContent;
  }

  it("counts captured nodes and edges, and says resources are collapsed, not filtered", () => {
    assert.equal(stats(), "6 nodes, 9 edges · resources collapsed into 1 bundle");
  });

  it("shows a fraction only for nodes a filter hides", () => {
    assert.equal(stats(new Set(["localhost"])), "5 / 6 nodes, 9 edges · resources collapsed into 1 bundle");
  });
  it("says when the graph could not be kept in this browser", () => {
    assert.match(stats(new Set(), true), / · not kept in this browser: use Save GEXF$/);
  });
});

describe("saveGraph", () => {
  // An IndexedDB stub whose transaction completes or aborts after put(), as
  // a write past the quota does.
  function save(outcome) {
    const seen = { updates: 0 };
    const tx = { objectStore: () => ({ put() { setTimeout(() => tx[outcome](), 0); } }) };
    const ctx = sandbox({
      graph: { order: 1, export: () => ({}) }, originalSizes: {}, saveFailed: false, liveRefreshTimer: null,
      DB_STORE: "graph", DB_KEY: "current", console: { warn() {} }, setTimeout,
      updateStats: () => seen.updates++, openDB: () => Promise.resolve({ transaction: () => tx }),
    }, ["function saveGraph() {"]);
    return { ctx, seen, settle: () => new Promise((r) => setTimeout(r, 5)) };
  }

  it("notices an aborted write, and clears the notice when a save succeeds", async () => {
    // It used to fire put() and forget it: past the quota, the graph stopped
    // persisting with no sign.
    const s = save("onabort");
    s.ctx.saveGraph();
    await s.settle();
    assert.equal(s.ctx.saveFailed, true);
    assert.equal(s.seen.updates, 1);
    const ok = save("oncomplete");
    ok.ctx.saveFailed = true;
    ok.ctx.saveGraph();
    await ok.settle();
    assert.equal(ok.ctx.saveFailed, false);
  });

  it("flushes queued live records before it exports", async () => {
    // A save on tab hide or unload would otherwise drop up to a flush's worth.
    const order = [];
    const s = save("oncomplete");
    s.ctx.graph = { order: 1, export: () => { order.push("export"); return {}; } };
    s.ctx.liveRefreshTimer = 9;
    s.ctx.flushLive = () => { order.push("flush"); s.ctx.liveRefreshTimer = null; };
    s.ctx.saveGraph();
    await s.settle();
    assert.deepEqual(order, ["flush", "export"]);
  });
});

describe("updateEmptyState", () => {
  function empty(liveState, nodes = 0) {
    const g = new Graph();
    for (let i = 0; i < nodes; i++) g.addNode("n" + i);
    const graphEmpty = { textContent: "", hidden: null, classList: { toggle(_c, on) { graphEmpty.hidden = on; } } };
    const ctx = sandbox({ graph: g, graphEmpty, liveState },
      ["function liveOpen() {", "function updateEmptyState() {"]);
    ctx.updateEmptyState();
    return graphEmpty;
  }

  it("lives outside the graph container, which sigma's kill() empties", () => {
    const html = readFileSync(new URL("../viewer/index.html", import.meta.url), "utf-8");
    assert.match(html, /<div id="graph-container"><\/div>/);
    assert.match(html, /id="graph-empty"/);
  });

  it("says what to do in the graph area until there is something to draw", () => {
    // First run used to be 85% empty canvas, with the only instructions in
    // 11px sidebar text.
    assert.equal(empty("off").textContent, "Connect to the extension, or drop a .gexf here.");
    assert.match(empty("connected").textContent, /^Listening\. .*collection is not paused/);
    assert.equal(empty("connected").hidden, false);
    assert.equal(empty("connected", 1).hidden, true);
  });
});

describe("undoClear", () => {
  it("brings back the cleared graph and saves it again, once", () => {
    // Clear dropped the graph and its saved copy at once, beside Save GEXF.
    const calls = [];
    const kept = new Graph();
    kept.addNode("a");
    const clearUndo = { classList: { add: () => calls.push("hide undo") } };
    const ctx = sandbox({
      graph: null, originalSizes: {}, maxVisitedCount: 1, clearUndo,
      clearedGraph: { graph: kept, originalSizes: { a: 3 }, maxVisitedCount: 7 },
      buildInvestigationIndexes: () => calls.push("index"),
      initRenderer: (o) => calls.push("render " + JSON.stringify(o)), saveGraph: () => calls.push("save"),
    }, ["function dropClearedGraph() {", "function undoClear() {"]);
    ctx.undoClear();
    assert.equal(ctx.graph, kept);
    assert.equal(ctx.maxVisitedCount, 7);
    assert.deepEqual(calls, ["hide undo", "index", 'render {"autoStartFA2":false}', "save"]);
    ctx.undoClear();
    assert.equal(calls.length, 4);
  });
});

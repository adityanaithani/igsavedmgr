/* global browser, IGLib */
/*
 * Runs inside the Instagram page (same-origin fetch with the page session).
 * All Instagram API calls live here; the popup only talks to this script.
 */
(function () {
  "use strict";

  var APP_ID = "936619743392459";
  var DELAY_MS = 2500;      // pacing between unsaves
  var BREAK_EVERY = 50;     // after every N unsaves
  var BREAK_MS = 60000;     // ...take a longer break
  var MAX_PAGES = 100;      // shortcut: hard cap on pagination pages
  var JOB_KEY = "job";
  var CANCEL_KEY = "cancelRequested";
  var mutationSeq = 0;    // client_mutation_id counter for GraphQL mutations

  var COLLECTION_TYPES = ["ALL_MEDIA_AUTO_COLLECTION", "MEDIA", "AUDIO_AUTO_COLLECTION"];

  // ---------------------------------------------------------------- helpers

  // Reads one cookie value from the page.
  function cookieValue(name) {
    var parts = String(document.cookie || "").split("; ");
    for (var i = 0; i < parts.length; i++) {
      var kv = parts[i].split("=");
      if (kv[0] === name) {
        var value = kv.slice(1).join("=");
        if (value) return value;
      }
    }
    return null;
  }

  function csrf() {
    var value = cookieValue("csrftoken");
    if (!value) throw new Error("Not logged in to Instagram (no csrftoken cookie)");
    return value;
  }

  async function api(path, options) {
    var opts = options || {};
    var method = opts.method || "GET";
    var headers = {
      "X-IG-App-ID": APP_ID,
      "X-CSRFToken": csrf(),
      "X-Requested-With": "XMLHttpRequest"
    };
    var init = { method: method, headers: headers, credentials: "same-origin" };
    if (method !== "GET" && opts.body !== undefined && opts.body !== null) {
      headers["Content-Type"] = "application/x-www-form-urlencoded";
      init.body = opts.body;
    }
    var res = await fetch(location.origin + path, init);
    var text = await res.text();
    var json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch (e) {
      json = null;
    }
    return { status: res.status, json: json, snippet: text.slice(0, 300) };
  }

  function unexpected(res) {
    return new Error(
      "Unexpected response from Instagram (HTTP " + res.status + "): " +
      (res.snippet || "<empty body>")
    );
  }

  function getJob() {
    return browser.storage.local.get(JOB_KEY).then(function (data) {
      return data && data[JOB_KEY] ? data[JOB_KEY] : null;
    });
  }

  function writeJob(job) {
    var payload = {};
    payload[JOB_KEY] = job;
    return browser.storage.local.set(payload);
  }

  function cancelRequested() {
    return browser.storage.local.get(CANCEL_KEY).then(function (data) {
      return !!(data && data[CANCEL_KEY]);
    });
  }

  function sleep(ms) {
    // Sleeps in small steps and gives up early when a cancel was requested.
    var deadline = Date.now() + ms;
    return (async function () {
      while (Date.now() < deadline) {
        if (await cancelRequested()) return false;
        await new Promise(function (r) { setTimeout(r, 250); });
      }
      return true;
    })();
  }

  // ------------------------------------------------------- graphql tokens

  var tokenCache = null;

  var TOKEN_PATTERNS = {
    dtsg: /"DTSGInitialData",\[\],\{"token":"([^"]+)"/,
    lsd: /"LSD",\[\],\{"token":"([^"]+)"/,
    actor: /"actorID":"(\d+)"/
  };

  function scanTokens(text) {
    var src = String(text || "");
    var out = {};
    var m = src.match(TOKEN_PATTERNS.dtsg);
    if (m) out.dtsg = m[1];
    m = src.match(TOKEN_PATTERNS.lsd);
    if (m) out.lsd = m[1];
    m = src.match(TOKEN_PATTERNS.actor);
    if (m) out.actor = m[1];
    return out;
  }

  // The GraphQL endpoint needs the fb_dtsg/lsd tokens that Instagram embeds in
  // its page. They are usually in an inline script, otherwise we pull the
  // homepage HTML and look there.
  async function pageTokens() {
    if (tokenCache) return tokenCache;
    var scripts = Array.from(document.scripts)
      .map(function (s) { return s.textContent || ""; })
      .join("\n");
    var tokens = scanTokens(scripts);
    if (!tokens.dtsg || !tokens.lsd) {
      var html = "";
      try {
        html = await (await fetch(location.origin + "/", { credentials: "same-origin" })).text();
      } catch (e) {
        html = "";
      }
      var more = scanTokens(html);
      tokens.dtsg = tokens.dtsg || more.dtsg;
      tokens.lsd = tokens.lsd || more.lsd;
      tokens.actor = tokens.actor || more.actor;
    }
    if (!tokens.dtsg) {
      throw new Error(
        "Could not read Facebook tokens from Instagram page " +
        "(are you logged in / is instagram.com loaded?)"
      );
    }
    tokenCache = tokens;
    return tokens;
  }

  // The account id Instagram expects in mutation inputs.
  async function viewerId() {
    var tokens = null;
    try {
      tokens = await pageTokens();
    } catch (e) {
      tokens = null;
    }
    return (tokens && tokens.actor) || cookieValue("ds_user_id") || "0";
  }

  // jazoest is "2" plus the sum of the dtsg char codes.
  function jazoest(token) {
    var sum = 0;
    for (var i = 0; i < token.length; i++) sum += token.charCodeAt(i);
    return "2" + sum;
  }

  // POST an Instagram GraphQL query or mutation. Doc ids are volatile, so
  // callers try several of them in order.
  async function gql(opName, docId, variables) {
    var tokens = await pageTokens();
    var headers = {
      "Content-Type": "application/x-www-form-urlencoded",
      "X-IG-App-ID": APP_ID,
      "X-CSRFToken": csrf()
    };
    if (tokens.lsd) headers["X-FB-LSD"] = tokens.lsd;
    if (opName) headers["X-FB-Friendly-Name"] = opName;

    var body = new URLSearchParams();
    body.set("av", await viewerId());
    body.set("__user", "0");
    body.set("__a", "1");
    body.set("fb_dtsg", tokens.dtsg);
    body.set("jazoest", jazoest(tokens.dtsg));
    if (tokens.lsd) body.set("lsd", tokens.lsd);
    body.set("fb_api_caller_class", "RelayModern");
    if (opName) body.set("fb_api_req_friendly_name", opName);
    body.set("variables", JSON.stringify(variables || {}));
    body.set("server_timestamps", "true");
    body.set("doc_id", docId);

    var res = await fetch(location.origin + "/api/graphql", {
      method: "POST",
      headers: headers,
      credentials: "same-origin",
      body: body.toString()
    });
    var text = await res.text();
    if (text.indexOf("for (;;);") === 0) text = text.slice("for (;;);".length);
    var json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch (e) {
      json = null;
    }
    return { status: res.status, json: json, snippet: text.slice(0, 300) };
  }

  // ------------------------------------------------------------ mutations

  // Doc ids are volatile: Meta rotates them with every bundle. The values
  // below are the Dec-2026 defaults; discoverDocIds() overrides them with the
  // ids that are live in the page bundles.
  var OPS = {
    unsave: {
      name: "PolarisAPIUnsavePostMutation",
      root: "xig_media_unsave",
      doc: "27203919972607144"
    },
    deleteCollection: {
      name: "PolarisAPIDeleteCollectionMutation",
      root: "xig_media_collection_delete",
      doc: "27488645427493280"
    }
  };

  var OPS_PATTERN =
    /__d\("(PolarisAPI\w+Mutation)_instagramRelayOperation",\[\],\(function\([a-z,]*\)\{[a-z]\.exports="(\d+)"/g;

  // The JS bundles Instagram loaded into this page.
  function bundleUrls() {
    var urls = [];
    var i;
    var scripts = Array.from(document.scripts);
    for (i = 0; i < scripts.length; i++) {
      if (scripts[i].src) urls.push(scripts[i].src);
    }
    var entries = [];
    try {
      entries = performance.getEntriesByType("resource");
    } catch (e) {
      entries = [];
    }
    for (i = 0; i < entries.length; i++) {
      if (entries[i] && entries[i].name) urls.push(entries[i].name);
    }
    var seen = {};
    var out = [];
    for (i = 0; i < urls.length; i++) {
      var url = urls[i];
      if (seen[url]) continue;
      seen[url] = true;
      if (/^https:\/\/[^/]*(cdninstagram|fbcdn|instagram)\.[a-z]+\/.*\.js(\?|$)/.test(url)) {
        out.push(url);
      }
    }
    return out;
  }

  // Look for the live doc ids of our mutations in the page bundles. A failure
  // here is harmless: the hardcoded defaults stay in place.
  async function discoverDocIds() {
    var urls = bundleUrls();
    var found = {};
    for (var i = 0; i < urls.length; i++) {
      var text = "";
      try {
        var res = await fetch(urls[i], { credentials: "omit" });
        text = await res.text();
      } catch (e) {
        text = "";
      }
      if (!text) continue;
      OPS_PATTERN.lastIndex = 0;
      var m;
      while ((m = OPS_PATTERN.exec(text)) !== null) {
        for (var key in OPS) {
          if (Object.prototype.hasOwnProperty.call(OPS, key) && OPS[key].name === m[1]) {
            found[key] = m[2];
          }
        }
      }
    }
    for (var k in found) {
      if (Object.prototype.hasOwnProperty.call(found, k) && OPS[k]) OPS[k].doc = found[k];
    }
  }

  var discovery = null;

  // Discovery runs once per page load.
  function discoverDocIdsOnce() {
    if (!discovery) discovery = discoverDocIds();
    return discovery;
  }

  // Older Instagram builds delete collections over REST: keep it as fallback.
  async function legacyDeleteCollection(collectionId) {
    var res = await api("/api/v1/collections/" + encodeURIComponent(collectionId) + "/delete/", {
      method: "POST",
      body: new URLSearchParams({ module_name: "collection_settings" })
    });
    return {
      ok: res.status >= 200 && res.status < 300 && !!(res.json && res.json.status === "ok"),
      status: res.status
    };
  }

  // ------------------------------------------------------------ collections

  // Instagram retired the old REST collection list endpoint (it now 404s), so
  // the collections come from the undocumented GraphQL endpoint instead. The
  // doc_id values below are volatile - Meta rotates them with every bundle -
  // so the candidates are tried in order and the first one that parses wins.
  var GQL_CANDIDATES = [
    {
      opName: "PolarisProfileSavedTabContentQuery",
      docId: "27584326974521636",
      vars: function (after) {
        return { after: after, collection_types: ["MEDIA"], first: 50 };
      }
    },
    {
      opName: "PolarisProfileSavedTabContentQuery",
      docId: "27959320833754327",
      vars: function (after) {
        return { after: after, collection_types: ["MEDIA"], first: 50 };
      }
    },
    {
      opName: "PolarisSavedCollectionPickerQuery",
      docId: "29115677831365401",
      vars: function (after) {
        return { after: after, first: 50 };
      },
      // Later pages of the picker query use a different doc id.
      nextDocId: "28466833206340367",
      nextVars: function (after) {
        return { after: after, first: 50 };
      }
    }
  ];

  async function listCollections() {
    var last = null;
    for (var c = 0; c < GQL_CANDIDATES.length; c++) {
      var cand = GQL_CANDIDATES[c];
      var out = [];
      var seen = {};
      var cursor = null;
      var parsed = false;
      for (var page = 0; page < MAX_PAGES; page++) {
        var docId = page > 0 && cand.nextDocId ? cand.nextDocId : cand.docId;
        var vars = (page > 0 && cand.nextVars ? cand.nextVars : cand.vars)(cursor);
        var res = await gql(cand.opName, docId, vars);
        last = res;
        var pageData = IGLib.parseGraphqlCollections(res.json);
        if (!pageData) break; // this doc id is dead -> try the next candidate
        parsed = true;
        for (var i = 0; i < pageData.collections.length; i++) {
          var col = pageData.collections[i];
          if (!seen[col.id]) {
            seen[col.id] = true;
            out.push(col);
          }
        }
        if (!pageData.hasNext) break;
        cursor = pageData.cursor;
        if (!cursor) break;
      }
      if (parsed) return out;
    }
    throw new Error(
      "Could not list collections (GraphQL): HTTP " + (last ? last.status : "?") + " " +
      (last ? (last.snippet || "<empty body>") : "")
    );
  }

  async function collectPks(collectionId, out) {
    var path = "/api/v1/feed/collection/" + encodeURIComponent(collectionId) + "/posts/";
    for (var page = 0; page < MAX_PAGES; page++) {
      var res = await api(path, { method: "GET" });
      var pks = res.json === null ? null : IGLib.extractMediaPks(res.json);
      if (!pks) throw unexpected(res);
      for (var i = 0; i < pks.length; i++) out.add(pks[i]);
      if (!IGLib.hasMore(res.json)) break;
      path = "/api/v1/feed/collection/" + encodeURIComponent(collectionId) +
        "/posts/?max_id=" + encodeURIComponent(IGLib.nextCursor(res.json));
    }
  }

  // -------------------------------------------------------------- the job

  async function runJob(selected) {
    var job = {
      status: "running",
      phase: "listing",
      collections: selected.map(function (c) {
        // count is null when Instagram does not report one: keep it unknown.
        var count = c.count === null || c.count === undefined ? null : Number(c.count);
        if (count !== null && !isFinite(count)) count = null;
        return { id: String(c.id), name: c.name, count: count };
      }),
      total: 0,
      unsaved: 0,
      deleted: 0,
      message: "",
      error: ""
    };

    try {
      var payload = {};
      payload[JOB_KEY] = job;
      payload[CANCEL_KEY] = false;
      await browser.storage.local.set(payload);

      // 0) Refresh the doc ids of our mutations from the page bundles. This is
      //    best-effort: when it fails the hardcoded defaults stay in place.
      try {
        await discoverDocIdsOnce();
      } catch (e) {
        // ignore, the hardcoded doc ids are used instead
      }

      // 1) Gather every post id of every selected collection first.
      // Unsave removes a post from all collections it is in, so de-duplicating
      // the pk list across collections is safe.
      var pks = new Set();
      for (var i = 0; i < job.collections.length; i++) {
        await collectPks(job.collections[i].id, pks);
      }

      // 2) Ready to unsave.
      job.total = pks.size;
      job.phase = "unsaving";
      job.unsaved = 0;
      await writeJob(job);

      var list = Array.from(pks);
      for (var p = 0; p < list.length; p++) {
        if (await cancelRequested()) {
          job.status = "cancelled";
          job.message = "Cancelled after unsaving " + job.unsaved + " of " + job.total;
          await writeJob(job);
          return;
        }
        var res = await gql(OPS.unsave.name, OPS.unsave.doc, {
          input: {
            media_id: String(list[p]),
            actor_id: await viewerId(),
            client_mutation_id: String(++mutationSeq)
          }
        });
        var check = IGLib.checkMutation(res.status, res.json, OPS.unsave.root, {
          requireDidDelete: false
        });
        if (!check.ok) {
          job.status = "error";
          job.message = check.message + " Nothing was deleted.";
          await writeJob(job);
          return;
        }
        job.unsaved++;
        await writeJob(job);
        await sleep(DELAY_MS);
        if (job.unsaved % BREAK_EVERY === 0) await sleep(BREAK_MS);
      }

      // 3) Delete the collections themselves.
      job.phase = "deleting";
      await writeJob(job);
      if (await cancelRequested()) {
        job.status = "cancelled";
        job.message = "Cancelled after unsaving " + job.unsaved + " of " + job.total;
        await writeJob(job);
        return;
      }
      for (var d = 0; d < job.collections.length; d++) {
        var col = job.collections[d];
        var del = await gql(OPS.deleteCollection.name, OPS.deleteCollection.doc, {
          input: {
            collection_id: String(col.id),
            actor_id: await viewerId(),
            client_mutation_id: String(++mutationSeq)
          }
        });
        var delCheck = IGLib.checkMutation(del.status, del.json, OPS.deleteCollection.root, {
          requireDidDelete: true
        });
        if (!delCheck.ok) {
          var reason = delCheck.message;
          // Older builds still delete over REST: try that once.
          if (delCheck.kind !== "blocked" && delCheck.kind !== "auth") {
            var legacy = await legacyDeleteCollection(col.id);
            if (legacy.ok) {
              job.deleted++;
              await writeJob(job);
              continue;
            }
            reason = reason + " (REST fallback failed with HTTP " + legacy.status + ")";
          }
          job.status = "error";
          job.message = "Unsaved all posts but failed to delete collection " + col.name +
            ": " + reason;
          await writeJob(job);
          return;
        }
        job.deleted++;
        await writeJob(job);
      }

      job.status = "done";
      job.phase = "done";
      job.message = "Unsaved " + job.unsaved + " posts and deleted " + job.deleted + " collections";
      await writeJob(job);
    } catch (err) {
      job.status = "error";
      job.error = err && err.message ? err.message : String(err);
      job.message = job.error;
      await writeJob(job);
    }
  }

  // ------------------------------------------------------------- messaging

  browser.runtime.onMessage.addListener(function (msg) {
    if (!msg || !msg.type) return undefined;

    if (msg.type === "list") {
      return listCollections()
        .then(function (collections) {
          return { ok: true, collections: collections };
        })
        .catch(function (err) {
          return { ok: false, error: err && err.message ? err.message : String(err) };
        });
    }

    if (msg.type === "run") {
      var selected = msg.collections;
      if (!Array.isArray(selected) || selected.length === 0) {
        return Promise.resolve({ ok: false, error: "Select at least one collection" });
      }
      return getJob().then(function (existing) {
        if (existing && existing.status === "running") {
          return { ok: false, error: "A job is already running" };
        }
        var payload = {};
        payload[JOB_KEY] = {
          status: "running",
          phase: "listing",
          collections: selected.map(function (c) {
            var count = c.count === null || c.count === undefined ? null : Number(c.count);
            if (count !== null && !isFinite(count)) count = null;
            return { id: String(c.id), name: c.name, count: count };
          }),
          total: 0,
          unsaved: 0,
          deleted: 0,
          message: "",
          error: ""
        };
        payload[CANCEL_KEY] = false;
        // Mark the job as running before returning, so a second run is rejected.
        return browser.storage.local.set(payload).then(function () {
          runJob(selected); // fire and forget, it reports through storage
          return { ok: true };
        });
      });
    }

    return undefined;
  });
})();

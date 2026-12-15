/* Node self-check for lib.js: no deps, run with `node selfcheck.js`. */
"use strict";

var assert = require("assert");
var fs = require("fs");
var path = require("path");
var IGLib = require("./lib.js");

// ---------------------------------------------------------------- helpers
assert.strictEqual(typeof IGLib.extractCollections, "function", "extractCollections missing");
assert.strictEqual(typeof IGLib.parseGraphqlCollections, "function", "parseGraphqlCollections missing");
assert.strictEqual(typeof IGLib.extractMediaPks, "function", "extractMediaPks missing");
assert.strictEqual(typeof IGLib.isBlockResponse, "function", "isBlockResponse missing");
assert.strictEqual(typeof IGLib.checkMutation, "function", "checkMutation missing");
assert.strictEqual(typeof IGLib.hasMore, "function", "hasMore missing");
assert.strictEqual(typeof IGLib.nextCursor, "function", "nextCursor missing");

// lib.js must not touch browser APIs (it is also loaded as a content script).
var libSource = fs.readFileSync(path.join(__dirname, "lib.js"), "utf8");
assert.ok(!/document\./.test(libSource), "lib.js must not reference document");
assert.ok(!/window\./.test(libSource), "lib.js must not reference window");
assert.ok(!/browser\./.test(libSource), "lib.js must not reference browser APIs");

// ------------------------------------------------------- extractCollections
var collections = IGLib.extractCollections({
  items: [
    { collection_id: 12, collection_name: "Travel", collection_type: "MEDIA", collection_media_count: 4 },
    { collection_id: "13", collection_name: "Auto", collection_type: "ALL_MEDIA_AUTO_COLLECTION", collection_media_count: 9 },
    { collection_id: 14, collection_name: "Food", collection_type: "MEDIA" }
  ]
});
assert.deepStrictEqual(collections, [
  { id: "12", name: "Travel", count: 4 },
  { id: "14", name: "Food", count: 0 }
], "extractCollections: only MEDIA collections, string ids, default count");
assert.strictEqual(IGLib.extractCollections({}), null, "extractCollections: missing items -> null");
assert.strictEqual(IGLib.extractCollections(null), null, "extractCollections: null -> null");

// --------------------------------------------------- parseGraphqlCollections
var unified = IGLib.parseGraphqlCollections({
  data: {
    viewer: {
      collections_unified_with_auto_collections: {
        edges: [
          {
            node: {
              collection_id: "12",
              collection_name: "Travel",
              collection_media_count: 4
            }
          },
          {
            node: {
              collection_id: "auto-all-posts",
              collection_name: "All posts",
              collection_media_count: 99
            }
          },
          {
            node: {
              id: 14,
              collection_name: "Food"
            }
          }
        ],
        page_info: { has_next_page: true, end_cursor: "CUR1" }
      }
    }
  }
});
assert.deepStrictEqual(unified, {
  collections: [
    { id: "12", name: "Travel", count: 4 },
    { id: "14", name: "Food", count: null }
  ],
  hasNext: true,
  cursor: "CUR1"
}, "parseGraphqlCollections: unified root, drop non-numeric ids, pagination fields");

var mediaCollections = IGLib.parseGraphqlCollections({
  data: {
    viewer: {
      media_collections: {
        edges: [
          { node: { collection_id: 21, collection_name: "Trips" } },
          { node: { collection_id: 22, collection_name: "Reels", collection_media_count: 7 } }
        ],
        page_info: { has_next_page: false, end_cursor: null }
      }
    }
  }
});
assert.deepStrictEqual(mediaCollections, {
  collections: [
    { id: "21", name: "Trips", count: null },
    { id: "22", name: "Reels", count: 7 }
  ],
  hasNext: false,
  cursor: null
}, "parseGraphqlCollections: media_collections root, missing count -> null");

assert.strictEqual(
  IGLib.parseGraphqlCollections({ errors: [{ message: "document with ID 1 was not found" }] }),
  null,
  "parseGraphqlCollections: errors only -> null"
);

var emptyEdges = IGLib.parseGraphqlCollections({
  data: { viewer: { collections_unified_with_auto_collections: { edges: [], page_info: {} } } }
});
assert.ok(emptyEdges && typeof emptyEdges === "object", "parseGraphqlCollections: empty edges -> object, not null");
assert.deepStrictEqual(emptyEdges, {
  collections: [],
  hasNext: false,
  cursor: null
}, "parseGraphqlCollections: empty edges -> empty collection list");

assert.strictEqual(IGLib.parseGraphqlCollections({ data: { viewer: {} } }), null,
  "parseGraphqlCollections: missing paths -> null");
assert.strictEqual(IGLib.parseGraphqlCollections(null), null,
  "parseGraphqlCollections: null -> null");

// ---------------------------------------------------------- extractMediaPks
var pks = IGLib.extractMediaPks({
  items: [
    { media: { id: "123_456", pk: "123" } },
    { media: { pk: "789" } },
    { media: {} },
    { nothing: true }
  ]
});
assert.deepStrictEqual(pks, ["123", "789"], "extractMediaPks: id split, pk fallback, skip missing media");
assert.strictEqual(IGLib.extractMediaPks({}), null, "extractMediaPks: missing items -> null");
assert.strictEqual(IGLib.extractMediaPks(undefined), null, "extractMediaPks: undefined -> null");

// --------------------------------------------------------- isBlockResponse
assert.strictEqual(IGLib.isBlockResponse(429, null), true, "isBlockResponse: 429 is a block");
assert.strictEqual(IGLib.isBlockResponse(200, { status: "fail", message: "feedback_required" }),
  true, "isBlockResponse: feedback_required is a block");
assert.strictEqual(IGLib.isBlockResponse(200, { status: "fail", message: "Please wait a few minutes" }),
  true, "isBlockResponse: please wait is a block");
assert.strictEqual(IGLib.isBlockResponse(200, { spam: true }), true, "isBlockResponse: spam is a block");
assert.strictEqual(IGLib.isBlockResponse(200, { status: "ok" }), false, "isBlockResponse: ok is not a block");
assert.strictEqual(IGLib.isBlockResponse(200, { status: "fail", message: "something else" }),
  false, "isBlockResponse: unrelated failure is not a block");
assert.strictEqual(IGLib.isBlockResponse(200, null), false, "isBlockResponse: null body is not a block");

// ----------------------------------------------------------- checkMutation
var unsaveOk = IGLib.checkMutation(200, {
  data: { xig_media_unsave: { media: { id: "1" } } }
}, "xig_media_unsave", { requireDidDelete: false });
assert.strictEqual(unsaveOk.ok, true, "checkMutation: unsave ok");
assert.strictEqual(unsaveOk.kind, "ok", "checkMutation: unsave ok kind");
assert.strictEqual(unsaveOk.message, "", "checkMutation: unsave ok message is empty");

var rateLimited = IGLib.checkMutation(429, null, "xig_media_unsave", {});
assert.strictEqual(rateLimited.ok, false, "checkMutation: 429 is not ok");
assert.strictEqual(rateLimited.kind, "blocked", "checkMutation: 429 kind");
assert.ok(/429/.test(rateLimited.message), "checkMutation: 429 message mentions the status");

var feedback = IGLib.checkMutation(200, {
  errors: [{ message: "feedback_required" }]
}, "xig_media_unsave", {});
assert.strictEqual(feedback.ok, false, "checkMutation: feedback_required is not ok");
assert.strictEqual(feedback.kind, "blocked", "checkMutation: feedback_required kind");

var login = IGLib.checkMutation(200, {
  errors: [{ message: "login_required" }]
}, "xig_media_unsave", {});
assert.strictEqual(login.ok, false, "checkMutation: login_required is not ok");
assert.strictEqual(login.kind, "auth", "checkMutation: login_required kind");

var docGone = IGLib.checkMutation(200, {
  errors: [{ message: "document with ID 1 was not found" }]
}, "xig_media_unsave", {});
assert.strictEqual(docGone.ok, false, "checkMutation: missing document is not ok");
assert.strictEqual(docGone.kind, "error", "checkMutation: missing document kind");
assert.ok(/document with ID 1 was not found/.test(docGone.message),
  "checkMutation: missing document message keeps the Instagram text");

var notJson = IGLib.checkMutation(200, null, "xig_media_unsave", {});
assert.strictEqual(notJson.ok, false, "checkMutation: null body is not ok");
assert.strictEqual(notJson.kind, "error", "checkMutation: null body kind");
assert.ok(/non-JSON/i.test(notJson.message), "checkMutation: null body message");

var serverError = IGLib.checkMutation(500, {
  errors: [{ message: "boom" }]
}, "xig_media_unsave", {});
assert.strictEqual(serverError.ok, false, "checkMutation: HTTP 500 is not ok");
assert.strictEqual(serverError.kind, "error", "checkMutation: HTTP 500 kind");
assert.ok(/500/.test(serverError.message), "checkMutation: HTTP 500 message mentions the status");

var noRoot = IGLib.checkMutation(200, { data: { something_else: {} } }, "xig_media_unsave", {});
assert.strictEqual(noRoot.ok, false, "checkMutation: missing root is not ok");
assert.strictEqual(noRoot.kind, "error", "checkMutation: missing root kind");
assert.ok(/xig_media_unsave/.test(noRoot.message), "checkMutation: missing root message names the root");

var deleteRefused = IGLib.checkMutation(200, {
  data: { xig_media_collection_delete: { did_delete: false } }
}, "xig_media_collection_delete", { requireDidDelete: true });
assert.strictEqual(deleteRefused.ok, false, "checkMutation: did_delete false is not ok");
assert.strictEqual(deleteRefused.kind, "error", "checkMutation: did_delete false kind");
assert.ok(/refused/i.test(deleteRefused.message), "checkMutation: did_delete false message");

var deleteOk = IGLib.checkMutation(200, {
  data: { xig_media_collection_delete: { did_delete: true } }
}, "xig_media_collection_delete", { requireDidDelete: true });
assert.strictEqual(deleteOk.ok, true, "checkMutation: did_delete true is ok");
assert.strictEqual(deleteOk.kind, "ok", "checkMutation: did_delete true kind");

// ------------------------------------------------------------- pagination
assert.strictEqual(IGLib.hasMore({ more_available: true, next_max_id: "5" }), true, "hasMore");
assert.strictEqual(IGLib.hasMore({ more_available: false, next_max_id: "5" }), false, "hasMore: no more");
assert.strictEqual(IGLib.nextCursor({ next_max_id: "5" }), "5", "nextCursor");
assert.strictEqual(IGLib.nextCursor({}), null, "nextCursor: none");

console.log("ok");

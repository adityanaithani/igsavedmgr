/* Pure helpers, no browser APIs here (safe to require() in Node). */
(function (root, factory) {
  var lib = factory();
  if (typeof module === "object" && module && module.exports) module.exports = lib;
  if (root) root.IGLib = lib;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  /**
   * From a /api/v1/collections/list/ page, keep only user collections (MEDIA).
   * Returns [{id, name, count}] or null when the payload is not a collections page.
   */
  function extractCollections(json) {
    if (!json || !Array.isArray(json.items)) return null;
    var out = [];
    for (var i = 0; i < json.items.length; i++) {
      var item = json.items[i];
      if (!item || item.collection_type !== "MEDIA") continue;
      var count = Number(item.collection_media_count);
      out.push({
        id: String(item.collection_id),
        name: item.collection_name,
        count: isFinite(count) ? count : 0
      });
    }
    return out;
  }

  // Where a GraphQL collections response may hide the connection, in the order
  // we try them. Each entry is a list of alternative paths inside json.data.
  var GQL_COLLECTION_PATHS = [
    [["viewer", "collections_unified_with_auto_collections"]],
    [
      ["xdt_api__v1__collections__list_graphql_connection"],
      ["viewer", "xdt_api__v1__collections__list_graphql_connection"]
    ],
    [["viewer", "media_collections"]]
  ];

  function pickPath(data, path) {
    var node = data;
    for (var i = 0; i < path.length; i++) {
      if (!node || typeof node !== "object") return null;
      node = node[path[i]];
    }
    return node && typeof node === "object" ? node : null;
  }

  /**
   * Parse an Instagram GraphQL collections response (POST /api/graphql).
   * Returns {collections: [{id, name, count}], hasNext, cursor}, where count is
   * null when the payload does not report one, or null when the payload holds
   * no collection connection at all (wrong doc id, GraphQL error, ...).
   */
  function parseGraphqlCollections(json) {
    if (!json || typeof json !== "object") return null;
    if (Array.isArray(json.errors) && !json.data) return null;
    var data = json.data;
    if (!data || typeof data !== "object") return null;

    for (var p = 0; p < GQL_COLLECTION_PATHS.length; p++) {
      var alternatives = GQL_COLLECTION_PATHS[p];
      for (var a = 0; a < alternatives.length; a++) {
        var connection = pickPath(data, alternatives[a]);
        if (!connection || !Array.isArray(connection.edges)) continue;
        var out = [];
        for (var i = 0; i < connection.edges.length; i++) {
          var edge = connection.edges[i];
          var node = edge && edge.node;
          if (!node || typeof node !== "object") continue;
          var id = String(node.collection_id || node.id);
          // Auto collections ("All posts", ...) have non-numeric ids: skip them.
          if (!/^\d+$/.test(id)) continue;
          out.push({
            id: id,
            name: node.collection_name || "",
            count: typeof node.collection_media_count === "number"
              ? node.collection_media_count
              : null
          });
        }
        var info = connection.page_info;
        return {
          collections: out,
          hasNext: !!(info && info.has_next_page),
          cursor: (info && info.end_cursor) || null
        };
      }
    }
    return null;
  }

  /**
   * From a /api/v1/feed/collection/<id>/posts/ page, pull the media pk of every
   * item. Returns an array of pk strings, or null when the payload is not a page.
   */
  function extractMediaPks(json) {
    if (!json || !Array.isArray(json.items)) return null;
    var out = [];
    for (var i = 0; i < json.items.length; i++) {
      var media = json.items[i] && json.items[i].media;
      if (!media) continue;
      if (media.id) {
        out.push(String(media.id).split("_")[0]);
      } else if (media.pk !== undefined && media.pk !== null) {
        out.push(String(media.pk));
      }
    }
    return out;
  }

  /**
   * Block detector: rate limit / "feedback required" / spam replies mean
   * Instagram refused the action, so we must stop instead of hammering it.
   * A non-JSON (null) body is treated as a plain error, not a block.
   */
  function isBlockResponse(status, json) {
    if (status === 429) return true;
    if (!json) return false;
    if (json.spam === true) return true;
    if (json.status === "fail") {
      var text = String(json.message || "") + " " + String(json.feedback_title || "");
      return /please wait|feedback_required|action blocked|rate limit|try again/i.test(text);
    }
    return false;
  }

  /**
   * Validate a GraphQL mutation response (POST /api/graphql).
   * Returns {ok, kind, message} where kind is "ok", "blocked", "auth" or
   * "error". Pure: no browser APIs, null-safe.
   */
  function checkMutation(status, json, root, opts) {
    if (status === 429) {
      return {
        ok: false,
        kind: "blocked",
        message: "Instagram rate-limited the request (HTTP 429). " +
          "Wait at least an hour and re-run; nothing was deleted."
      };
    }
    if (json == null) {
      return {
        ok: false,
        kind: "error",
        message: "Unexpected non-JSON response (HTTP " + status + "). " +
          "Reload the Instagram tab and try again."
      };
    }

    var errs = Array.isArray(json.errors) ? json.errors : [];
    var errMsg = errs.length ? String(errs[0].message || errs[0].summary || "") : "";

    if (/login_required|checkpoint_required|not logged in|require_login/i.test(errMsg)) {
      return {
        ok: false,
        kind: "auth",
        message: "You appear to be logged out of Instagram or Instagram wants you " +
          "to confirm your account. Log in, reload the tab, and try again."
      };
    }

    if (json.spam === true ||
      /feedback_required|please wait|action blocked|temporarily blocked|rate limit/i
        .test(errMsg + " " + JSON.stringify(json))) {
      return {
        ok: false,
        kind: "blocked",
        message: "Instagram blocked or rate-limited the action. Stopped to protect " +
          "the account — wait a while (a few hours to a day) and re-run; nothing was deleted."
      };
    }

    if (!(status >= 200 && status < 300)) {
      return {
        ok: false,
        kind: "error",
        message: "Mutation failed (HTTP " + status + "): " + errMsg
      };
    }

    if (errs.length) {
      return {
        ok: false,
        kind: "error",
        message: "Mutation failed: " + (errMsg || "unknown Instagram error")
      };
    }

    var rootVal = json.data && json.data[root];
    if (rootVal == null) {
      return {
        ok: false,
        kind: "error",
        message: "Mutation failed: unexpected response (no " + root + ")."
      };
    }

    if (opts && opts.requireDidDelete && rootVal.did_delete === false) {
      return {
        ok: false,
        kind: "error",
        message: "Instagram refused to delete the collection."
      };
    }

    return { ok: true, kind: "ok", message: "" };
  }

  /** True when the page says more results exist. */
  function hasMore(json) {
    return !!(json && json.more_available === true && json.next_max_id);
  }

  /** The cursor for the next page, or null. */
  function nextCursor(json) {
    if (!json || !json.next_max_id) return null;
    return json.next_max_id;
  }

  return {
    extractCollections: extractCollections,
    parseGraphqlCollections: parseGraphqlCollections,
    extractMediaPks: extractMediaPks,
    isBlockResponse: isBlockResponse,
    checkMutation: checkMutation,
    hasMore: hasMore,
    nextCursor: nextCursor
  };
});

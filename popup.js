/* global browser */
/*
 * Popup UI. No inline handlers: everything is wired up here with addEventListener.
 * The real work happens in the content script; this popup only sends messages
 * and renders the job state that is kept in storage.local.
 */
(function () {
  "use strict";

  var el = {};
  var collections = [];
  var checked = new Set();
  var view = "loading";
  var job = null;

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }

  function byId(id) {
    return document.getElementById(id);
  }

  function show(name) {
    view = name;
    el.loading.hidden = name !== "loading";
    el.error.hidden = name !== "error";
    el.selection.hidden = name !== "selection";
    el.review.hidden = name !== "review";
    el.progress.hidden = name !== "progress";
  }

  async function init() {
    el.loading = byId("view-loading");
    el.error = byId("view-error");
    el.selection = byId("view-selection");
    el.review = byId("view-review");
    el.progress = byId("view-progress");
    el.errorText = byId("error-text");
    el.list = byId("collection-list");
    el.reviewList = byId("review-list");
    el.reviewSummary = byId("review-summary");
    el.reviewBtn = byId("btn-review");
    el.backBtn = byId("btn-back");
    el.confirmBtn = byId("btn-confirm");
    el.retryBtn = byId("btn-retry");
    el.cancelBtn = byId("btn-cancel");
    el.newBtn = byId("btn-new");
    el.phase = byId("progress-phase");
    el.bar = byId("progress-bar");
    el.counts = byId("progress-counts");
    el.message = byId("progress-message");

    el.reviewBtn.addEventListener("click", onReview);
    el.backBtn.addEventListener("click", onBack);
    el.confirmBtn.addEventListener("click", onConfirm);
    el.retryBtn.addEventListener("click", loadCollections);
    el.cancelBtn.addEventListener("click", onCancel);
    el.newBtn.addEventListener("click", onNewRun);

    browser.storage.onChanged.addListener(function (changes, area) {
      if (area !== "local" || !changes.job) return;
      job = changes.job.newValue || null;
      if (view === "progress") renderProgress(job);
    });

    var data = await browser.storage.local.get(["job", "cancelRequested"]);
    var stored = data && data.job ? data.job : null;
    if (stored) {
      job = stored;
      renderProgress(stored);
      show("progress");
      return;
    }
    await loadCollections();
  }

  // ------------------------------------------------------------- selection

  async function loadCollections() {
    show("loading");
    var tabs = [];
    try {
      tabs = await browser.tabs.query({ url: ["https://www.instagram.com/*"] });
    } catch (e) {
      tabs = [];
    }
    var tab = null;
    for (var i = 0; i < tabs.length; i++) {
      if (tabs[i].active) { tab = tabs[i]; break; }
    }
    if (!tab) tab = tabs.length ? tabs[0] : null;
    if (!tab) {
      el.errorText.textContent = "Open instagram.com in a tab first.";
      show("error");
      return;
    }

    var res = null;
    try {
      res = await browser.tabs.sendMessage(tab.id, { type: "list" });
    } catch (e) {
      el.errorText.textContent = "Reload the Instagram tab, then reopen this popup.";
      show("error");
      return;
    }
    if (!res || !res.ok) {
      el.errorText.textContent = (res && res.error) || "Could not load collections from Instagram.";
      show("error");
      return;
    }

    collections = res.collections || [];
    checked = new Set();
    renderSelection();
    show("selection");
  }

  function renderSelection() {
    el.list.textContent = "";
    for (var i = 0; i < collections.length; i++) {
      var col = collections[i];
      var li = document.createElement("li");
      var label = document.createElement("label");
      var box = document.createElement("input");
      box.type = "checkbox";
      box.value = col.id;
      box.checked = checked.has(col.id);
      box.addEventListener("change", function (e) {
        if (e.target.checked) checked.add(e.target.value);
        else checked.delete(e.target.value);
        el.reviewBtn.disabled = checked.size === 0;
      });
      var name = document.createElement("span");
      name.textContent = col.name;
      var count = document.createElement("span");
      count.className = "count";
      count.textContent = col.count == null ? "" : "(" + col.count + ")";
      label.appendChild(box);
      label.appendChild(name);
      label.appendChild(count);
      li.appendChild(label);
      el.list.appendChild(li);
    }
    el.reviewBtn.disabled = checked.size === 0;
  }

  function selectedCollections() {
    return collections.filter(function (c) { return checked.has(c.id); });
  }

  // ---------------------------------------------------------------- review

  function onReview() {
    var picked = selectedCollections();
    if (!picked.length) return;
    var known = picked.every(function (c) {
      return typeof c.count === "number" && isFinite(c.count);
    });
    var warning = " Posts also disappear from any other collections they are in.";
    if (known) {
      var posts = picked.reduce(function (sum, c) { return sum + c.count; }, 0);
      el.reviewSummary.textContent =
        posts + " posts will be unsaved permanently, then " + picked.length +
        " collections deleted." + warning;
    } else {
      var names = picked.map(function (c) { return c.name; }).join(", ");
      el.reviewSummary.textContent =
        "The exact number of posts will be counted when the run starts. " +
        "Selected collections: " + names +
        ". Posts in them will be unsaved permanently, then the collections deleted." +
        warning;
    }
    el.reviewList.textContent = "";
    for (var i = 0; i < picked.length; i++) {
      var li = document.createElement("li");
      li.textContent = picked[i].count == null
        ? picked[i].name
        : picked[i].name + " (" + picked[i].count + ")";
      el.reviewList.appendChild(li);
    }
    show("review");
  }

  function onBack() {
    renderSelection();
    show("selection");
  }

  async function onConfirm() {
    var picked = selectedCollections();
    if (!picked.length) return;
    var tab = await findTab();
    if (!tab) {
      el.errorText.textContent = "Open instagram.com in a tab first.";
      show("error");
      return;
    }
    var res = null;
    try {
      res = await browser.tabs.sendMessage(tab.id, { type: "run", collections: picked });
    } catch (e) {
      el.errorText.textContent = "Reload the Instagram tab, then reopen this popup.";
      show("error");
      return;
    }
    if (!res || !res.ok) {
      el.errorText.textContent = (res && res.error) || "Could not start the job.";
      show("error");
      return;
    }
    job = await readJob();
    renderProgress(job);
    show("progress");
  }

  async function findTab() {
    var tabs = [];
    try {
      tabs = await browser.tabs.query({ url: ["https://www.instagram.com/*"] });
    } catch (e) {
      tabs = [];
    }
    for (var i = 0; i < tabs.length; i++) {
      if (tabs[i].active) return tabs[i];
    }
    return tabs.length ? tabs[0] : null;
  }

  // -------------------------------------------------------------- progress

  function readJob() {
    return browser.storage.local.get("job").then(function (data) {
      return (data && data.job) || null;
    });
  }

  var PHASES = {
    listing: "Listing posts…",
    unsaving: "Unsaving posts…",
    deleting: "Deleting collections…",
    done: "Finished"
  };

  var STATUS_LABELS = {
    done: "Done",
    error: "Error",
    cancelled: "Cancelled"
  };

  function renderProgress(state) {
    var running = !!state && state.status === "running";
    var phase = (state && state.phase) || "listing";
    if (running) {
      el.phase.textContent = PHASES[phase] || "Working…";
    } else if (state && state.status === "done") {
      el.phase.textContent = "Finished";
    } else if (state && state.status === "cancelled") {
      el.phase.textContent = "Cancelled";
    } else {
      el.phase.textContent = "Stopped";
    }

    var total = (state && state.total) || 0;
    var unsaved = (state && state.unsaved) || 0;
    var deleted = (state && state.deleted) || 0;
    var count = state && state.collections ? state.collections.length : 0;
    el.counts.textContent = "Unsaved " + unsaved + "/" + total + " posts · Deleted " +
      deleted + "/" + count + " collections";
    el.bar.max = total > 0 ? total : 1;
    el.bar.value = unsaved;

    var msg = (state && state.message) || "";
    if (!running && state && state.status !== "done") {
      msg = (STATUS_LABELS[state.status] || state.status) + ": " + msg;
    }
    el.message.textContent = msg;

    el.cancelBtn.hidden = !running;
    el.newBtn.hidden = running || !state;
  }

  function onCancel() {
    browser.storage.local.set({ cancelRequested: true });
  }

  async function onNewRun() {
    await browser.storage.local.remove(["job", "cancelRequested"]);
    job = null;
    checked = new Set();
    await loadCollections();
  }
})();

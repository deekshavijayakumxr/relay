(function () {
  const state = {
    selectedRange: null,
    lastTotalEvents: 0,
    destinations: [],
    events: [],
    activeEventId: null,
  };

  function el(id) {
    return document.getElementById(id);
  }

  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function fmtTime(iso) {
    if (!iso) return "—";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    return d.toISOString().slice(11, 19) + " UTC";
  }

  function statusLabel(status, retries) {
    const s = String(status || "queued").toLowerCase();
    const attempt = Number(retries ?? 0);

    if (s === "delivered") return { text: "Delivered", cls: "ok" };

    if (s === "needs_attention" || s === "failed") {
      return { text: attempt > 0 ? `Failed (${attempt}/5)` : "Failed", cls: "err" };
    }

    if (s === "retrying") {
      return { text: attempt > 0 ? `Retrying (${attempt}/5)` : "Retrying", cls: "warn" };
    }

    return { text: "Queued", cls: "warn" };
  }

  function startClock() {
    const tick = () => {
      el("utc-clock").textContent = new Date().toISOString().slice(11, 19) + " UTC";
    };
    tick();
    setInterval(tick, 1000);
  }

  async function fetchJson(url, opts) {
    const res = await fetch(url, opts);
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data };
  }

  function renderTimeline(buckets, pulseLast) {
    const strip = el("signal-strip");
    const readout = el("signal-readout");
    const list = Array.isArray(buckets) ? buckets : [];
    const maxTotal = Math.max(1, ...list.map((b) => Number(b.total ?? b.count ?? 0)));

    strip.innerHTML = "";

    const padded =
      list.length >= 60
        ? list.slice(-60)
        : [
            ...Array.from({ length: 60 - list.length }, () => ({ total: 0 })),
            ...list,
          ];

    padded.forEach((b, idx) => {
      const total = Number(b.total ?? b.count ?? 0);
      const failed = Number(b.needs_attention ?? b.failed ?? 0);
      const retrying = Number(b.retrying ?? 0);
      const delivered = Number(b.delivered ?? 0);
      const worst = String(
        b.worst_status ||
          (failed > 0
            ? "needs_attention"
            : retrying > 0
              ? "retrying"
              : total > 0
                ? "delivered"
                : "")
      );

      const slot = document.createElement("button");
      slot.type = "button";
      slot.className = "sig-slot";
      if (total > 0) slot.classList.add("active");
      if (worst === "retrying") slot.classList.add("retrying");
      if (worst === "needs_attention" || failed > 0) slot.classList.add("failed");
      if (pulseLast && idx === padded.length - 1 && total > 0) slot.classList.add("pop");

      const stick = document.createElement("span");
      stick.className = "sig-stick";
      if (total > 0) {
        const pct = Math.max(22, Math.round((total / maxTotal) * 100));
        stick.style.height = `${pct}%`;
      }
      slot.appendChild(stick);

      const minsAgo = 59 - idx;
      const minuteUtc = b.start ? new Date(b.start).toISOString().slice(11, 16) + " UTC" : `-${minsAgo}m`;
      const endUtc = b.end ? new Date(b.end).toISOString().slice(11, 16) + " UTC" : minuteUtc;
      const label = total === 0
        ? `${minuteUtc} · 0 events`
        : `${minuteUtc} · ${delivered} delivered, ${failed} failed`;
      slot.title = label;

      slot.addEventListener("mouseenter", () => {
        readout.textContent = label;
      });

      slot.addEventListener("click", () => {
        if (b.start && b.end) {
          state.selectedRange = { from: b.start, to: b.end, failed };
          el("window-controls").classList.remove("hidden");
          el("window-label").textContent = `Selected: ${minuteUtc.replace(" UTC", "")}–${endUtc} (${total} events, ${failed} failed)`;
          el("replay-window-btn").textContent = `Replay Window (${failed} failed)`;
          loadOverview();
        }
      });

      strip.appendChild(slot);
    });
  }

  function renderDestinations(dests) {
    const sorted = (Array.isArray(dests) ? dests : [])
      .slice()
      .sort((a, b) => String(a.slug || a.name).localeCompare(String(b.slug || b.name)));

    state.destinations = sorted;

    const strip = el("dest-strip");
    strip.innerHTML = "";

    sorted.forEach((d) => {
      const slug = String(d.slug || d.name);
      const mode = String(d.mock_mode || "healthy");
      const paused = Boolean(d.paused);
      const ledCls = paused || mode === "slow" ? "warn" : mode === "failing" ? "err" : "ok";
      const stateText = paused
        ? "PAUSED"
        : mode === "failing"
          ? "DEGRADED · 500 mode"
          : mode === "slow"
            ? "SLOW · 4s delay"
            : "HEALTHY";

      const item = document.createElement("div");
      item.className = "dest-item";
      item.innerHTML = `<span class="led ${ledCls}"></span><strong>${esc(slug.toUpperCase())}</strong><span>${esc(stateText)}</span>`;

      const toggle = document.createElement("button");
      toggle.type = "button";
      toggle.className = "text-link";
      toggle.textContent = paused ? "[Resume]" : "[Pause]";
      toggle.addEventListener("click", async () => {
        await fetchJson(`/api/destinations/${encodeURIComponent(slug)}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ paused: !paused }),
        });
        await refreshAll();
      });

      item.appendChild(toggle);
      strip.appendChild(item);
    });

    const addBtn = document.createElement("button");
    addBtn.id = "add-dest-toggle";
    addBtn.type = "button";
    addBtn.className = "text-link";
    addBtn.textContent = "+ Add destination";
    addBtn.addEventListener("click", () => {
      if (document.getElementById("add-dest-form")) return;
      const form = document.createElement("form");
      form.id = "add-dest-form";
      form.className = "add-dest-form";
      form.innerHTML = '<input id="new-dest-name" placeholder="analytics" required /><input id="new-dest-url" placeholder="/mock/analytics or https://..." required /><button class="hw-btn hw-btn-ink" type="submit">Save</button><button id="cancel-add-dest" class="hw-btn hw-btn-ghost" type="button">Cancel</button>';
      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        const name = document.getElementById("new-dest-name").value.trim();
        const url = document.getElementById("new-dest-url").value.trim();
        const r = await fetchJson("/api/destinations", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name, url }),
        });
        if (r.ok) await refreshAll();
      });
      form.querySelector("#cancel-add-dest").addEventListener("click", () => form.remove());
      strip.appendChild(form);
      document.getElementById("new-dest-name").focus();
    });
    strip.appendChild(addBtn);

    const switches = el("dock-switches");
    switches.innerHTML = "";

    sorted.forEach((d) => {
      const slug = String(d.slug || d.name);
      const mode = String(d.mock_mode || "healthy");
      const wrap = document.createElement("div");
      wrap.className = "seg-wrap";
      wrap.innerHTML = `<span class="dock-eyebrow">${esc(slug)}</span>`;

      const seg = document.createElement("div");
      seg.className = "seg";

      [
        ["healthy", "200 OK"],
        ["failing", "500 Fail"],
        ["slow", "4s Slow"],
      ].forEach(([val, label]) => {
        const b = document.createElement("button");
        b.type = "button";
        b.textContent = label;
        if (mode === val) b.classList.add("active");
        b.addEventListener("click", async () => {
          await fetchJson(`/api/destinations/${encodeURIComponent(slug)}`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ mock_mode: val }),
          });
          await refreshAll();
        });
        seg.appendChild(b);
      });

      wrap.appendChild(seg);
      switches.appendChild(wrap);
    });
  }

  function renderAttention(data) {
    const groups = data.needs_attention || data.needsAttention || [];
    const affected = Number(
      data.affected_entities ??
        data.affectedEntities ??
        (Array.isArray(groups)
          ? groups.filter((g) => g.entity_key && g.entity_key !== "unscoped").length
          : 0)
    );

    const pill = el("affected-pill");
    pill.textContent = `${affected} affected ${affected === 1 ? "entity" : "entities"}`;
    pill.className = `status-pill ${affected > 0 || groups.length > 0 ? "alert" : "clear"}`;

    const replayAllBtn = el("replay-all-btn");
    const box = el("attention-list");
    box.innerHTML = "";

    if (!Array.isArray(groups) || groups.length === 0) {
      replayAllBtn.classList.add("hidden");
      box.innerHTML = `<div class="attention-empty">All destinations caught up — 0 deliveries need attention.</div>`;
      return;
    }

    replayAllBtn.classList.remove("hidden");
    replayAllBtn.textContent = `Replay All (${groups.length})`;
    replayAllBtn.onclick = async () => {
      for (const g of groups) {
        const ids = Array.isArray(g.deliveries)
          ? g.deliveries.map((d) => d.id)
          : g.delivery_id
            ? [g.delivery_id]
            : g.id
              ? [g.id]
              : [];

        for (const id of ids) {
          await fetchJson(`/api/deliveries/${id}/replay`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ force: true }),
          });
        }
      }
      await refreshAll();
    };

    groups.forEach((g) => {
      const entity = g.entity_key || "unscoped";
      const deliveries = Array.isArray(g.deliveries) ? g.deliveries : [g];
      const count = deliveries.length;
      const sample = deliveries[0] || {};

      const row = document.createElement("div");
      row.className = "attention-row";
      row.innerHTML = `<div><div class="attention-title">${esc(entity)}</div><div class="attention-meta">${count} failed ${count === 1 ? "delivery" : "deliveries"} · ${esc(sample.destination_name || sample.destination || "destination")}</div></div>`;

      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "hw-btn hw-btn-ghost";
      btn.textContent = "Replay";
      btn.addEventListener("click", async (ev) => {
        ev.stopPropagation();
        for (const d of deliveries) {
          const id = d.id || d.delivery_id;
          if (!id) continue;
          await fetchJson(`/api/deliveries/${id}/replay`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ force: true }),
          });
        }
        await refreshAll();
      });

      row.appendChild(btn);
      row.addEventListener("click", () => {
        const eid = sample.event_id || g.event_id;
        if (eid) openEventDrawer(eid);
      });
      box.appendChild(row);
    });
  }

  function renderEvents(events) {
    const tbody = el("stream-body");
    const list = Array.isArray(events) ? events : [];
    state.events = list;

    if (list.length === 0) {
      tbody.innerHTML = `<tr><td colspan="5" class="table-note">No events yet. Use + Stripe, + Shopify, + GitHub, or Burst 100 below.</td></tr>`;
      return;
    }

    tbody.innerHTML = "";

    list.forEach((ev) => {
      const tr = document.createElement("tr");
      const resolveDestName = (d, idx) => {
        const direct = d.destination_name || d.destination || d.slug || d.name || d.dest_name;
        if (direct && direct !== "dest") return String(direct).toLowerCase();
        const found = state.destinations.find((x) => Number(x.id) === Number(d.destination_id));
        if (found) return String(found.slug || found.name).toLowerCase();
        if (Number(d.destination_id) === 1) return "storefront";
        if (Number(d.destination_id) === 2) return "fulfillment";
        return idx === 0 ? "fulfillment" : "storefront";
      };
      const deliveries = (Array.isArray(ev.deliveries) ? ev.deliveries : [])
        .map((d, idx) => ({ ...d, _destName: resolveDestName(d, idx) }))
        .sort((a, b) => a._destName.localeCompare(b._destName));

      const chips =
        deliveries.length > 0
          ? deliveries
              .map((d) => {
                const name = d._destName;
                const info = statusLabel(d.status, d.retry_count ?? d.attempt_count);
                return `<span class="slot-chip ${info.cls}">${esc(name)} · ${esc(info.text)}</span>`;
              })
              .join("")
          : `<span class="slot-chip warn">${esc(ev.status || "queued")}</span>`;

      const evLabel = ev.event_type || ev.upstream_event_id || `#${ev.id}`;

      tr.innerHTML = `<td>${esc(fmtTime(ev.received_at || ev.created_at))}</td><td>${esc(ev.source || "—")}</td><td>${esc(evLabel)}</td><td>${esc(ev.entity_key || "unscoped")}</td><td>${chips}</td>`;
      tr.addEventListener("click", () => openEventDrawer(ev.id));
      tbody.appendChild(tr);
    });
  }

  async function openEventDrawer(eventId) {
    state.activeEventId = eventId;

    const drawer = el("detail-drawer");
    const backdrop = el("drawer-backdrop");
    drawer.classList.add("open");
    drawer.setAttribute("aria-hidden", "false");
    backdrop.classList.remove("hidden");

    const body = el("drawer-body");
    el("drawer-title").textContent = `Event #${eventId}`;
    el("drawer-sub").textContent = "Loading delivery trace...";
    body.innerHTML = "";

    const res = await fetchJson(`/api/events/${encodeURIComponent(eventId)}`);
    if (!res.ok) {
      el("drawer-sub").textContent = `Failed to load (${res.status})`;
      body.innerHTML = `<div class="warn-banner">${esc(res.data.error || "Could not load event details.")}</div>`;
      return;
    }

    const ev = res.data.event || res.data;
    const deliveries = res.data.deliveries || ev.deliveries || [];
    const attempts = res.data.attempts || deliveries.flatMap((d) => d.attempts || []);
    const diffLines = res.data.diff || res.data.payload_diff || [];

    el("drawer-title").textContent = `${ev.source || "webhook"} · ${ev.event_type || "#" + eventId}`;
    el("drawer-sub").textContent = `entity: ${ev.entity_key || "unscoped"} · received ${fmtTime(ev.received_at || ev.created_at)}`;

    const maxMs = Math.max(100, ...attempts.map((a) => Number(a.duration_ms || 0)));

    const wfHtml =
      attempts.length > 0
        ? attempts
            .map((a, i) => {
              const ms = Number(a.duration_ms || 0);
              const pct = Math.max(6, Math.round((ms / maxMs) * 100));
              const code = Number(a.response_code || a.response_status || 0);
              const cls = code >= 200 && code < 300 ? "" : code >= 400 || code === 0 ? "err" : "warn";
              return `<div class="wf-row"><span>Attempt ${i + 1} (${code || "ERR"})</span><div class="wf-track"><div class="wf-fill ${cls}" style="width:${pct}%"></div></div><span>${ms} ms</span></div>`;
            })
            .join("")
        : `<div class="mono-meta">No outbound attempts recorded yet.</div>`;

    const diffHtml =
      Array.isArray(diffLines) && diffLines.length > 0
        ? diffLines
            .map((line) => {
              const txt =
                typeof line === "string"
                  ? line
                  : `${line.type === "added" || line.added ? "+" : line.type === "removed" || line.removed ? "-" : " "} ${line.value ?? line.line ?? ""}`;
              const cls = txt.startsWith("+") ? "diff-add" : txt.startsWith("-") ? "diff-rem" : "diff-ctx";
              return `<span class="${cls}">${esc(txt)}</span>`;
            })
            .join("")
        : `<span class="diff-ctx">No prior 200 OK baseline diff available for this event type yet.</span>`;

    const firstDelivery = deliveries[0];
    const reqHeaders = attempts[attempts.length - 1]?.request_headers || ev.headers || {};
    const resHeaders = attempts[attempts.length - 1]?.response_headers || {};

    body.innerHTML = `
      <div class="drawer-block">
        <h3>HTTP Attempt Waterfall</h3>
        ${wfHtml}
      </div>
      <div class="drawer-block">
        <h3>Request vs Response Headers</h3>
        <div class="headers-grid">
          <pre class="code-box">${esc(JSON.stringify(reqHeaders, null, 2))}</pre>
          <pre class="code-box">${esc(JSON.stringify(resHeaders, null, 2))}</pre>
        </div>
      </div>
      <div class="drawer-block">
        <h3>Diff vs Last 200 OK</h3>
        <pre class="code-box">${diffHtml}</pre>
      </div>
      <div class="drawer-block">
        <h3>Edit &amp; Replay (preserves immutable raw_body)</h3>
        <textarea id="edit-payload-box" class="json-editor">${esc(ev.raw_body || "")}</textarea>
        <div id="replay-warning" class="warn-banner hidden" style="margin-top:8px;"></div>
        <div style="margin-top:10px;display:flex;gap:8px;flex-wrap:wrap;">
          <button id="replay-edited-btn" class="hw-btn hw-btn-ink" type="button">Replay with Edits</button>
          <button id="force-edited-btn" class="hw-btn hw-btn-ghost hidden" type="button">Force Replay Anyway</button>
        </div>
      </div>
    `;

    const sendEditReplay = async (force) => {
      if (!firstDelivery) return;

      const overrideBody = el("edit-payload-box").value;
      const r = await fetchJson(`/api/deliveries/${firstDelivery.id}/replay`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ override_body: overrideBody, force }),
      });

      if (r.status === 409 || r.data?.warning) {
        const w = el("replay-warning");
        w.textContent = r.data.warning || r.data.message || "Destination failed its last 3+ attempts.";
        w.classList.remove("hidden");
        el("force-edited-btn").classList.remove("hidden");
        return;
      }

      await refreshAll();
      await openEventDrawer(eventId);
    };

    el("replay-edited-btn")?.addEventListener("click", () => sendEditReplay(false));
    el("force-edited-btn")?.addEventListener("click", () => sendEditReplay(true));
  }

  function closeDrawer() {
    el("detail-drawer").classList.remove("open");
    el("detail-drawer").setAttribute("aria-hidden", "true");
    el("drawer-backdrop").classList.add("hidden");
    state.activeEventId = null;
  }

  async function loadOverview() {
    const params = new URLSearchParams();
    const status = el("filter-status").value;
    const source = el("filter-source").value;

    if (status) params.set("status", status);
    if (source) params.set("source", source);
    if (state.selectedRange) {
      params.set("from", state.selectedRange.from);
      params.set("to", state.selectedRange.to);
    }

    const res = await fetchJson(`/api/overview?${params.toString()}`);
    if (!res.ok) {
      el("stream-body").innerHTML = `<tr><td colspan="5" class="table-note">Could not load /api/overview (HTTP ${res.status}).</td></tr>`;
      return;
    }

    renderDestinations(res.data.destinations || []);
    renderAttention(res.data);
    renderEvents(res.data.events || res.data.recent_events || []);
  }

  async function refreshAll() {
    const tl = await fetchJson("/api/timeline?minutes=60");

    if (tl.ok) {
      const buckets = tl.data.buckets || tl.data;
      const totalNow = Array.isArray(buckets)
        ? buckets.reduce((acc, b) => acc + Number(b.total ?? b.count ?? 0), 0)
        : 0;
      const shouldPop = totalNow > state.lastTotalEvents;
      state.lastTotalEvents = totalNow;
      renderTimeline(buckets, shouldPop);
      const readout = el("signal-readout");
      if (readout) readout.textContent = `-30m · ${totalNow} events in last 60m`;
    }

    await loadOverview();
  }

  document.addEventListener("DOMContentLoaded", () => {
    startClock();
    refreshAll();
    setInterval(refreshAll, 3000);

    el("refresh-btn").addEventListener("click", refreshAll);
    el("filter-status").addEventListener("change", loadOverview);
    el("filter-source").addEventListener("change", loadOverview);
    el("drawer-close").addEventListener("click", closeDrawer);
    el("drawer-backdrop").addEventListener("click", closeDrawer);

    el("clear-window-btn").addEventListener("click", () => {
      state.selectedRange = null;
      el("window-controls").classList.add("hidden");
      loadOverview();
    });

    el("replay-window-btn").addEventListener("click", async () => {
      if (!state.selectedRange) return;
      await fetchJson("/api/replay-window", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          from: state.selectedRange.from,
          to: state.selectedRange.to,
          force: true,
        }),
      });
      await refreshAll();
    });

    el("mobile-apply").addEventListener("click", () => {
      const from = el("mobile-from").value;
      const to = el("mobile-to").value;
      if (from && to) {
        state.selectedRange = {
          from: new Date(from).toISOString(),
          to: new Date(to).toISOString(),
          failed: 0,
        };
        el("window-controls").classList.remove("hidden");
        el("window-label").textContent = "Custom range";
        loadOverview();
      }
    });

    document.querySelectorAll("[data-sim-source]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const source = btn.getAttribute("data-sim-source");
        const count = Number(btn.getAttribute("data-sim-count") || "1");
        btn.disabled = true;
        try {
          await fetchJson("/api/sim/send", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ source, count }),
          });
          setTimeout(refreshAll, 300);
        } finally {
          btn.disabled = false;
        }
      });
    });

    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && state.activeEventId !== null) {
        closeDrawer();
      }
    });
  });
})();
document.addEventListener('DOMContentLoaded', () => {
    let timelineData = [];
    let overviewData = { destinations: [], needs_attention: { grouped_by_entity: [], affected_entities_count: 0 }, recent_events: [] };
    let selectedRange = { from: null, to: null, failedCount: 0 };
    let currentEventId = null;
    let currentEventList = [];
    let pendingReplayPayload = null;

    // DOM Elements
    const timelineScrubber = document.getElementById('timeline-scrubber');
    const selectionActions = document.getElementById('selection-actions');
    const selectionSummary = document.getElementById('selection-summary');
    const replayWindowBtn = document.getElementById('replay-window-btn');
    const clearSelectionBtn = document.getElementById('clear-selection-btn');
    const destinationsStrip = document.getElementById('destinations-strip');
    const needsAttentionContainer = document.getElementById('needs-attention-container');
    const affectedCountBadge = document.getElementById('affected-count-badge');
    const eventStreamTbody = document.getElementById('event-stream-tbody');
    const filterStatus = document.getElementById('filter-status');
    const filterSource = document.getElementById('filter-source');
    const refreshBtn = document.getElementById('refresh-btn');
    
    // Drawer elements
    const drawerBackdrop = document.getElementById('drawer-backdrop');
    const detailDrawer = document.getElementById('detail-drawer');
    const drawerClose = document.getElementById('drawer-close');
    const drawerTitle = document.getElementById('drawer-title');
    const drawerSubtitle = document.getElementById('drawer-subtitle');
    const drawerBody = document.getElementById('drawer-body');

    // Test Bench elements
    const toggleTestBench = document.getElementById('toggle-test-bench');
    const testBenchDrawer = document.getElementById('test-bench-drawer');
    const testBenchToggle = document.getElementById('test-bench-toggle');
    const testBenchToggleIcon = document.getElementById('test-bench-toggle-icon');
    const simSource = document.getElementById('sim-source');
    const simCount = document.getElementById('sim-count');
    const simSendBtn = document.getElementById('sim-send-btn');
    const simBurst100 = document.getElementById('sim-burst-100');
    const destinationsToggles = document.getElementById('destinations-toggles');

    // Modal elements
    const modalBackdrop = document.getElementById('modal-backdrop');
    const degradedModalMessage = document.getElementById('degraded-modal-message');
    const modalForceBtn = document.getElementById('modal-force-btn');
    const modalCancelBtn = document.getElementById('modal-cancel-btn');

    // Mobile inputs
    const mobileRangeInputs = document.querySelector('.mobile-range-inputs');
    const mobileFrom = document.getElementById('mobile-from');
    const mobileTo = document.getElementById('mobile-to');
    const mobileApplyRange = document.getElementById('mobile-apply-range');

    const isMobile = window.innerWidth < 640;
    if (isMobile) {
        timelineScrubber.classList.add('hidden');
        mobileRangeInputs.classList.remove('hidden');
    }

    async function loadData() {
        try {
            const timelineRes = await fetch('/api/timeline?minutes=60');
            timelineData = await timelineRes.json();
            renderTimeline();

            const params = new URLSearchParams();
            if (filterStatus.value) params.set('status', filterStatus.value);
            if (filterSource.value) params.set('source', filterSource.value);
            if (selectedRange.from) params.set('from', selectedRange.from);
            if (selectedRange.to) params.set('to', selectedRange.to);

            const overviewRes = await fetch(`/api/overview?${params.toString()}`);
            overviewData = await overviewRes.json();
            renderOverview();
        } catch (e) {
            console.error('Failed to load data:', e);
        }
    }

    function renderTimeline() {
        if (isMobile) return;
        timelineScrubber.innerHTML = '';
        if (!timelineData.length) {
            timelineScrubber.innerHTML = '<div class="muted" style="padding:12px;">No timeline data</div>';
            return;
        }

        timelineData.forEach((bucket, idx) => {
            const bar = document.createElement('div');
            bar.className = `scrubber-bar status-${bucket.worst_status}`;
            if (bucket.total === 0) bar.style.opacity = '0.3';
            bar.title = `${bucket.start} - ${bucket.end}\nTotal: ${bucket.total} (Delivered: ${bucket.delivered}, Retrying: ${bucket.retrying}, Needs Attention: ${bucket.needs_attention})`;
            
            bar.addEventListener('click', () => {
                // Select a range of 5 minutes centered around idx, or single bucket
                const startIdx = Math.max(0, idx - 2);
                const endIdx = Math.min(timelineData.length - 1, idx + 2);
                selectedRange.from = timelineData[startIdx].start;
                selectedRange.to = timelineData[endIdx].end;
                
                let failed = 0;
                for (let i = startIdx; i <= endIdx; i++) {
                    failed += timelineData[i].needs_attention;
                }
                selectedRange.failedCount = failed;

                highlightSelectedBars(startIdx, endIdx);
                selectionSummary.textContent = `${new Date(selectedRange.from).toLocaleTimeString()} - ${new Date(selectedRange.to).toLocaleTimeString()}`;
                replayWindowBtn.textContent = `Replay Window (${failed} failed)`;
                selectionActions.classList.remove('hidden');
                loadData();
            });

            timelineScrubber.appendChild(bar);
        });
    }

    function highlightSelectedBars(startIdx, endIdx) {
        const bars = timelineScrubber.querySelectorAll('.scrubber-bar');
        bars.forEach((b, i) => {
            if (i >= startIdx && i <= endIdx) {
                b.classList.add('selected');
            } else {
                b.classList.remove('selected');
            }
        });
    }

    function renderOverview() {
        // Render Destinations Status Strip
        destinationsStrip.innerHTML = '';
        destinationsToggles.innerHTML = '';

        overviewData.destinations.forEach(dest => {
            // Status Strip item
            const statusItem = document.createElement('div');
            statusItem.className = 'destination-status-item';
            let dotClass = 'healthy';
            if (dest.paused) dotClass = 'paused';
            else if (dest.mock_mode === 'failing') dotClass = 'failing';
            else if (dest.mock_mode === 'slow') dotClass = 'slow';

            statusItem.innerHTML = `
                <span class="status-dot ${dotClass}"></span>
                <span>${dest.name}</span>
                <span class="muted">(${dest.mock_mode}${dest.paused ? ', paused' : ''})</span>
            `;
            destinationsStrip.appendChild(statusItem);

            // Test Bench toggle item
            const toggleItem = document.createElement('div');
            toggleItem.className = 'dest-toggle-item';
            toggleItem.innerHTML = `
                <div>
                    <strong>${dest.name}</strong>
                    <div class="muted" style="font-size:11px;">${dest.url}</div>
                </div>
                <div style="display:flex; gap:6px; align-items:center;">
                    <select class="filter-select mode-select" data-slug="${dest.slug}">
                        <option value="healthy" ${dest.mock_mode === 'healthy' ? 'selected' : ''}>Healthy</option>
                        <option value="failing" ${dest.mock_mode === 'failing' ? 'selected' : ''}>Failing (500)</option>
                        <option value="slow" ${dest.mock_mode === 'slow' ? 'selected' : ''}>Slow (4s)</option>
                    </select>
                    <button class="btn-secondary pause-btn" data-slug="${dest.slug}">${dest.paused ? 'Resume' : 'Pause'}</button>
                </div>
            `;
            destinationsToggles.appendChild(toggleItem);
        });

        // Attach event listeners for destination toggles
        document.querySelectorAll('.mode-select').forEach(sel => {
            sel.addEventListener('change', async (e) => {
                const slug = e.target.getAttribute('data-slug');
                const mock_mode = e.target.value;
                await fetch(`/api/destinations/${slug}`, {
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ mock_mode })
                });
                loadData();
            });
        });

        document.querySelectorAll('.pause-btn').forEach(btn => {
            btn.addEventListener('click', async (e) => {
                const slug = e.target.getAttribute('data-slug');
                // Find current paused state from overviewData
                const dest = overviewData.destinations.find(d => d.slug === slug);
                const paused = !dest.paused;
                await fetch(`/api/destinations/${slug}`, {
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ paused })
                });
                loadData();
            });
        });

        // Render Needs Attention Queue
        const needsAtt = overviewData.needs_attention;
        affectedCountBadge.textContent = `${needsAtt.affected_entities_count} affected entities`;
        needsAttentionContainer.innerHTML = '';

        if (!needsAtt.grouped_by_entity || needsAtt.grouped_by_entity.length === 0) {
            needsAttentionContainer.innerHTML = '<div class="empty-state muted" style="padding:12px;">No deliveries requiring attention</div>';
        } else {
            needsAtt.grouped_by_entity.forEach(item => {
                const card = document.createElement('div');
                card.className = 'needs-attention-card';
                card.innerHTML = `
                    <div class="needs-attention-info">
                        <div>
                            <strong>Entity Key:</strong> <span class="mono">${item.entity_key}</span>
                        </div>
                        <span class="badge badge-crimson">${item.count} failed deliveries</span>
                    </div>
                    <button class="btn-secondary replay-entity-btn" data-entity="${item.entity_key}">Replay Entity</button>
                `;
                needsAttentionContainer.appendChild(card);
            });
        }

        // Render Chronological Event Stream
        currentEventList = overviewData.recent_events;
        eventStreamTbody.innerHTML = '';
        if (!currentEventList.length) {
            eventStreamTbody.innerHTML = '<tr><td colspan="5" class="empty-state">No events found</td></tr>';
            return;
        }

        currentEventList.forEach(ev => {
            const tr = document.createElement('tr');
            tr.className = 'event-row';
            tr.addEventListener('click', () => openDetailDrawer(ev.id));

            const timeStr = new Date(ev.created_at).toLocaleTimeString();
            const deliveriesHtml = (ev.deliveries || []).map(d => `
                <span class="delivery-pill ${d.status}">${d.destination_id === 1 ? 'storefront' : 'fulfillment'}: ${d.status}${d.retry_count > 0 ? ` (r${d.retry_count})` : ''}</span>
            `).join('');

            tr.innerHTML = `
                <td class="mono">${timeStr}</td>
                <td><span class="badge badge-muted">${ev.source}</span></td>
                <td>
                    <div class="mono" style="font-weight:500;">${ev.upstream_event_id || ev.id}</div>
                    <div class="muted" style="font-size:11px;">${ev.event_type || 'custom'}</div>
                </td>
                <td class="mono">${ev.entity_key}</td>
                <td>
                    <div class="delivery-pills">${deliveriesHtml}</div>
                </td>
            `;
            eventStreamTbody.appendChild(tr);
        });
    }

    async function openDetailDrawer(eventId) {
        currentEventId = eventId;
        drawerBackdrop.classList.remove('hidden');
        detailDrawer.classList.add('open');
        drawerBody.innerHTML = '<div class="loading-state">Loading event details...</div>';

        try {
            const res = await fetch(`/api/events/${eventId}`);
            const data = await res.json();
            renderEventDetails(data);
        } catch (e) {
            drawerBody.innerHTML = '<div class="empty-state" style="color:var(--crimson);">Failed to load event details</div>';
        }
    }

    function renderEventDetails(data) {
        const { event, deliveries, delivery_attempts, diff } = data;
        drawerTitle.textContent = `Event #${event.id} (${event.source})`;
        drawerSubtitle.textContent = event.upstream_event_id || '';

        let deliveriesHtml = deliveries.map(d => `
            <div style="display:flex; justify-content:space-between; align-items:center; background:var(--canvas); padding:10px; border:1px solid var(--border); border-radius:var(--radius); margin-bottom:8px;">
                <div>
                    <strong>${d.destination_name}</strong>
                    <div class="muted mono" style="font-size:11px;">${d.destination_url}</div>
                    <div style="margin-top:4px;"><span class="badge badge-${d.status}">${d.status}</span> (retries: ${d.retry_count})</div>
                </div>
                <button class="btn-primary replay-delivery-btn" data-delivery-id="${d.id}">Replay Delivery</button>
            </div>
        `).join('');

        // Attempt Waterfall scaled to slowest attempt
        const maxDuration = Math.max(...delivery_attempts.map(a => a.duration_ms || 10), 100);
        let waterfallHtml = '';
        if (delivery_attempts.length === 0) {
            waterfallHtml = '<div class="muted" style="font-size:12px;">No delivery attempts recorded yet</div>';
        } else {
            waterfallHtml = delivery_attempts.map(a => {
                const duration = a.duration_ms || 0;
                const widthPct = Math.max(2, Math.min(100, (duration / maxDuration) * 100));
                return `
                    <div class="waterfall-bar-row">
                        <div class="waterfall-bar-meta">
                            <span>Attempt #${a.id} (${a.destination_name}) - ${a.status} ${a.response_code ? `[${a.response_code}]` : ''}</span>
                            <span>${duration}ms</span>
                        </div>
                        <div class="waterfall-track">
                            <div class="waterfall-fill ${a.status}" style="width: ${widthPct}%;"></div>
                        </div>
                        ${a.error_message ? `<div class="muted" style="font-size:11px; color:var(--crimson);">${a.error_message}</div>` : ''}
                    </div>
                `;
            }).join('');
        }

        // Headers side-by-side
        const reqHeadersStr = JSON.stringify(event.headers || {}, null, 2);
        let respHeadersStr = '{}';
        if (delivery_attempts.length > 0 && delivery_attempts[delivery_attempts.length - 1].response_headers) {
            try {
                respHeadersStr = JSON.stringify(JSON.parse(delivery_attempts[delivery_attempts.length - 1].response_headers), null, 2);
            } catch (e) {
                respHeadersStr = delivery_attempts[delivery_attempts.length - 1].response_headers;
            }
        }

        // Diff view
        let diffHtml = '<div class="muted">No payload diff available against previous delivered events.</div>';
        if (diff && diff.length > 0) {
            diffHtml = `<div class="diff-container">` + diff.map(d => {
                let cls = 'diff-equal';
                if (d.type === 'insert') cls = 'diff-insert';
                else if (d.type === 'delete') cls = 'diff-delete';
                return `<div class="diff-line ${cls}">${d.type === 'insert' ? '+ ' : d.type === 'delete' ? '- ' : '  '}${escapeHtml(d.line)}</div>`;
            }).join('') + `</div>`;
        }

        drawerBody.innerHTML = `
            <div class="drawer-section">
                <h4>Deliveries</h4>
                ${deliveriesHtml}
            </div>
            <div class="drawer-section">
                <h4>Attempt Waterfall</h4>
                <div class="waterfall-container">
                    ${waterfallHtml}
                </div>
            </div>
            <div class="drawer-section">
                <h4>Request vs Response Headers</h4>
                <div class="headers-grid">
                    <div class="header-box">
                        <h5>Request Headers</h5>
                        <pre><code>${escapeHtml(reqHeadersStr)}</code></pre>
                    </div>
                    <div class="header-box">
                        <h5>Latest Response Headers</h5>
                        <pre><code>${escapeHtml(respHeadersStr)}</code></pre>
                    </div>
                </div>
            </div>
            <div class="drawer-section">
                <h4>Payload Diff vs Last 200 OK</h4>
                ${diffHtml}
            </div>
            <div class="drawer-section">
                <h4>Replay with Edits (Inline JSON Editor)</h4>
                <textarea id="edit-payload-textarea" class="editor-textarea">${escapeHtml(event.raw_body)}</textarea>
                <button id="submit-edited-replay" class="btn-primary" style="margin-top:8px;">Replay with Edits</button>
            </div>
        `;

        // Attach listeners for replay buttons inside drawer
        document.querySelectorAll('.replay-delivery-btn').forEach(btn => {
            btn.addEventListener('click', async () => {
                const deliveryId = btn.getAttribute('data-delivery-id');
                await triggerReplay(deliveryId, null, false);
            });
        });

        const submitEditedBtn = document.getElementById('submit-edited-replay');
        if (submitEditedBtn) {
            submitEditedBtn.addEventListener('click', async () => {
                const overrideBody = document.getElementById('edit-payload-textarea').value;
                // Find first delivery id for this event
                if (deliveries.length > 0) {
                    await triggerReplay(deliveries[0].id, overrideBody, false);
                }
            });
        }
    }

    async function triggerReplay(deliveryId, overrideBody, force) {
        const payload = {};
        if (overrideBody !== null && overrideBody !== undefined) {
            payload.override_body = overrideBody;
        }
        if (force) {
            payload.force = true;
        }

        try {
            const res = await fetch(`/api/deliveries/${deliveryId}/replay`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            });

            if (res.status === 409) {
                const errData = await res.json();
                pendingReplayPayload = { type: 'delivery', id: deliveryId, overrideBody };
                degradedModalMessage.textContent = errData.message || 'Target destination has failed its last 3+ attempts.';
                modalBackdrop.classList.remove('hidden');
                return;
            }

            if (res.ok) {
                closeDetailDrawer();
                loadData();
            } else {
                const err = await res.json();
                alert(`Replay failed: ${err.error || 'Unknown error'}`);
            }
        } catch (e) {
            console.error('Replay error:', e);
            alert('Replay request failed');
        }
    }

    function closeDetailDrawer() {
        drawerBackdrop.classList.add('hidden');
        detailDrawer.classList.remove('open');
        currentEventId = null;
    }

    drawerClose.addEventListener('click', closeDetailDrawer);
    drawerBackdrop.addEventListener('click', closeDetailDrawer);

    // Keyboard navigation (Escape to close, Up/Down arrow keys for event stream navigation)
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
            closeDetailDrawer();
            modalBackdrop.classList.add('hidden');
        }
        if (currentEventId && currentEventList.length > 0) {
            const idx = currentEventList.findIndex(ev => ev.id === currentEventId);
            if (idx !== -1) {
                if (e.key === 'ArrowDown' && idx < currentEventList.length - 1) {
                    e.preventDefault();
                    openDetailDrawer(currentEventList[idx + 1].id);
                } else if (e.key === 'ArrowUp' && idx > 0) {
                    e.preventDefault();
                    openDetailDrawer(currentEventList[idx - 1].id);
                }
            }
        }
    });

    // Replay Window Button
    replayWindowBtn.addEventListener('click', async () => {
        if (!selectedRange.from || !selectedRange.to) return;
        await triggerWindowReplay(selectedRange.from, selectedRange.to, false);
    });

    async function triggerWindowReplay(from, to, force) {
        try {
            const res = await fetch('/api/replay-window', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ from, to, force })
            });

            if (res.status === 409) {
                const errData = await res.json();
                pendingReplayPayload = { type: 'window', from, to };
                degradedModalMessage.textContent = errData.message || 'Destination has failed its last 3+ attempts.';
                modalBackdrop.classList.remove('hidden');
                return;
            }

            if (res.ok) {
                const data = await res.json();
                alert(`Successfully reprocessed ${data.reprocessed_count} deliveries.`);
                loadData();
            } else {
                const err = await res.json();
                alert(`Window replay failed: ${err.error || 'Unknown error'}`);
            }
        } catch (e) {
            console.error('Window replay error:', e);
            alert('Window replay request failed');
        }
    }

    clearSelectionBtn.addEventListener('click', () => {
        selectedRange = { from: null, to: null, failedCount: 0 };
        selectionActions.classList.add('hidden');
        highlightSelectedBars(-1, -1);
        loadData();
    });

    // Test Bench Drawer Toggle
    testBenchToggle.addEventListener('click', () => {
        testBenchDrawer.classList.toggle('collapsed');
        testBenchToggleIcon.textContent = testBenchDrawer.classList.contains('collapsed') ? '▲' : '▼';
    });
    toggleTestBench.addEventListener('click', () => {
        testBenchDrawer.classList.remove('collapsed');
        testBenchToggleIcon.textContent = '▼';
    });

    // Sim Send
    simSendBtn.addEventListener('click', async () => {
        const source = simSource.value;
        const count = parseInt(simCount.value) || 1;
        await sendSimEvents(source, count);
    });

    simBurst100.addEventListener('click', async () => {
        await sendSimEvents('stripe', 100);
    });

    async function sendSimEvents(source, count) {
        try {
            const res = await fetch('/api/sim/send', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ source, count })
            });
            if (res.ok) {
                loadData();
            } else {
                const err = await res.json();
                alert(`Sim send failed: ${err.error || 'Unknown error'}`);
            }
        } catch (e) {
            console.error('Sim send error:', e);
            alert('Sim send request failed');
        }
    }

    // Modal Force Replay Handlers
    modalCancelBtn.addEventListener('click', () => {
        modalBackdrop.classList.add('hidden');
        pendingReplayPayload = null;
    });

    modalForceBtn.addEventListener('click', async () => {
        modalBackdrop.classList.add('hidden');
        if (!pendingReplayPayload) return;

        if (pendingReplayPayload.type === 'delivery') {
            await triggerReplay(pendingReplayPayload.id, pendingReplayPayload.overrideBody, true);
        } else if (pendingReplayPayload.type === 'window') {
            await triggerWindowReplay(pendingReplayPayload.from, pendingReplayPayload.to, true);
        }
        pendingReplayPayload = null;
    });

    // Filters and Refresh
    filterStatus.addEventListener('change', loadData);
    filterSource.addEventListener('change', loadData);
    refreshBtn.addEventListener('click', loadData);

    mobileApplyRange.addEventListener('click', () => {
        if (mobileFrom.value && mobileTo.value) {
            selectedRange.from = new Date(mobileFrom.value).toISOString();
            selectedRange.to = new Date(mobileTo.value).toISOString();
            loadData();
        }
    });

    // Initial load and periodic polling every 5s
    loadData();
    setInterval(loadData, 5000);

    function escapeHtml(str) {
        if (!str) return '';
        return str.replace(/&/g, '&amp;')
                  .replace(/</g, '&lt;')
                  .replace(/>/g, '&gt;')
                  .replace(/"/g, '&quot;')
                  .replace(/'/g, '&#039;');
    }
});

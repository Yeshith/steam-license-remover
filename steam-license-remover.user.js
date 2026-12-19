// ==UserScript==
// @name         Steam License Remover
// @namespace    https://github.com/Yeshith
// @version      6.0
// @description  Review and remove free Steam licenses from an in-page panel. Optional burst of removals with no wait, then paced removal with a live countdown. Can keep going across every following license page and resumes by itself after each page load.
// @author       Yeshith_Goud (Steam) / Yeshith (GitHub)
// @match        https://store.steampowered.com/account/licenses/*
// @run-at       document-idle
// @grant        none
// ==/UserScript==

(async function () {
    'use strict';

    // ============================================================
    // CONFIGURATION
    // ============================================================

    // Sustained pace once the burst is used up: one removal per DELAY_MS.
    const DELAY_MS = 6 * 60 * 1000;

    // Removals allowed back-to-back before pacing starts (panel default).
    // Valve doesn't document the budget; community reports put it around 30.
    const DEFAULT_BURST = 10;
    const MAX_BURST = 30;
    const BURST_GAP_MS = 1500;          // pause between requests inside a burst

    const PAGE_GAP_MS = 3000;           // pause before loading the next page
    const RESUME_GRACE_S = 5;           // cancel window after an automatic page reload
    const RESUME_WINDOW_MS = 2 * 60 * 60 * 1000; // older saved runs are not resumed on their own

    // `success` values from /account/removelicense that mean "slow down".
    const RATE_LIMIT_CODES = [84];
    const MAX_BACKOFF_STEPS = 4;        // rate-limit wait grows up to (1 + 4) x DELAY_MS
    const MAX_CONSECUTIVE_FAILS = 5;    // an unattended run stops after this many failures in a row

    // Always skipped: timed licenses, nothing to gain by removing them.
    const ALWAYS_SKIP = [/free weekend/i];
    // Skipped only when "Skip demos" is ticked. v5 skipped these unconditionally,
    // but Steam shows a Remove link on many demos, so it is now opt-in.
    const DEMO_PATTERN = /\bdemo\b/i;

    const STORE_KEY = 'slr.state.v6';

    // ============================================================
    // LOGGING HELPERS
    // ============================================================

    const STYLE = {
        info:    'color:#3498db;font-weight:bold;',
        success: 'color:#2ecc71;font-weight:bold;',
        error:   'color:#e74c3c;font-weight:bold;',
        warn:    'color:#f1c40f;font-weight:bold;',
        header:  'color:#9b59b6;font-weight:bold;font-size:13px;'
    };

    const ts = () => new Date().toLocaleTimeString();
    const log = (type, msg) => console.log(`%c[${ts()}] ${msg}`, STYLE[type] || '');
    const section = (title) => console.log(`%c\n── ${title} ──`, STYLE.header);

    function banner() {
        console.log(
            '%c' +
            '╔══════════════════════════════════════════╗\n' +
            '║          STEAM LICENSE REMOVER            ║\n' +
            '║ ────────────────────────────────────────  ║\n' +
            '║  by Yeshith_Goud (Steam) · Yeshith (GH)   ║\n' +
            '╚══════════════════════════════════════════╝',
            'color:#66c0f4;font-weight:bold;font-size:13px;line-height:1.4;'
        );
    }

    const fmt = (s) => `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;

    // ============================================================
    // SAVED STATE (localStorage, so a run survives page loads)
    // ============================================================

    const store = {
        load() { try { return JSON.parse(localStorage.getItem(STORE_KEY)); } catch { return null; } },
        save(s) { s.updatedAt = Date.now(); try { localStorage.setItem(STORE_KEY, JSON.stringify(s)); } catch { /* ignore */ } },
        clear() { try { localStorage.removeItem(STORE_KEY); } catch { /* ignore */ } }
    };

    let current = null;        // state of the active run
    let stopRequested = false;
    let busy = false;
    let progress = '';

    // ============================================================
    // DOM EXTRACTION
    // ============================================================

    // The page passes the package name to RemoveFreeLicense() as base64 (UTF-8).
    function decodeName(b64) {
        try {
            const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
            return new TextDecoder('utf-8').decode(bytes);
        } catch {
            return '';
        }
    }

    function extractAppIds(row) {
        const ids = new Set();
        row.querySelectorAll('a[href*="/app/"]').forEach(a => {
            const m = a.getAttribute('href').match(/\/app\/(\d+)/);
            if (m) ids.add(m[1]);
        });
        return Array.from(ids);
    }

    function cellTitle(row) {
        const cell = row.querySelectorAll('td')[1];
        if (!cell) return '';
        const clone = cell.cloneNode(true);
        clone.querySelectorAll('.free_license_remove_link').forEach(el => el.remove());
        return clone.textContent.replace(/\s+/g, ' ').trim();
    }

    function getRemovableLicenses() {
        const out = [];
        document.querySelectorAll('a[href^="javascript:RemoveFreeLicense"]').forEach(link => {
            const m = link.getAttribute('href').match(/RemoveFreeLicense\(\s*(\d+)\s*,\s*'([^']*)'/);
            if (!m) return;
            const row = link.closest('tr');
            out.push({
                packageId: m[1],
                title: decodeName(m[2]) || (row ? cellTitle(row) : ''),
                appIds: row ? extractAppIds(row) : [],
                row
            });
        });
        return out;
    }

    const isSkipped = (l, s) =>
        ALWAYS_SKIP.some(p => p.test(l.title)) || (s.skipDemos && DEMO_PATTERN.test(l.title));

    const isKept = (l, keep) => [l.packageId, ...l.appIds].some(id => keep.includes(id));

    const toTableRow = ({ packageId, title, appIds }) =>
        ({ packageId, title, appIds: appIds.join(', ') || '-' });

    // "Visualizzazione delle licenze 4101-4200 di 35278" (any locale with the same shape)
    function pageInfo() {
        const el = document.querySelector('.license_paginator_ctn span');
        const m = el && el.textContent.match(/(\d[\d.,]*)\s*[-–]\s*(\d[\d.,]*)\D+(\d[\d.,]*)\s*$/);
        if (!m) return null;
        const n = (s) => parseInt(s.replace(/\D/g, ''), 10);
        return { from: n(m[1]), to: n(m[2]), total: n(m[3]) };
    }

    // ============================================================
    // PANEL
    // ============================================================

    const ui = {};

    function setStatus(text) { if (ui.status) ui.status.textContent = text; }

    function setRunningUI(running) {
        ui.start.disabled = running;
        ui.stop.disabled = !running;
        [ui.burst, ui.burstN, ui.auto, ui.demo].forEach(i => { i.disabled = running; });
    }

    function buildPanel(saved) {
        const css = document.createElement('style');
        css.textContent = `
            #slr-panel{position:fixed;right:16px;bottom:16px;z-index:99999;width:300px;padding:12px 14px;
                background:#1b2838;color:#c6d4df;border:1px solid #2a475e;border-radius:3px;
                font:12px/1.45 "Motiva Sans",Arial,sans-serif;box-shadow:0 4px 18px rgba(0,0,0,.55)}
            #slr-panel h4{margin:0 0 8px;font-size:13px;font-weight:normal;color:#66c0f4}
            #slr-panel label{display:flex;align-items:center;gap:6px;margin:4px 0}
            #slr-panel input[type=number]{width:46px;padding:1px 3px;background:#101822;color:#c6d4df;border:1px solid #3d4b5c}
            #slr-status{margin:8px 0;min-height:3em;color:#fff;white-space:pre-line;word-break:break-word}
            #slr-panel button{margin-right:6px;padding:5px 12px;border:0;border-radius:2px;color:#fff;cursor:pointer}
            #slr-start{background:#5c7e10}
            #slr-stop{background:#8f3a3a}
            #slr-panel button:disabled,#slr-panel input:disabled{opacity:.45;cursor:default}
            #slr-panel :focus-visible{outline:2px solid #66c0f4;outline-offset:2px}`;
        document.head.appendChild(css);

        const panel = document.createElement('div');
        panel.id = 'slr-panel';
        panel.innerHTML = `
            <h4>Steam license remover</h4>
            <label><input type="checkbox" id="slr-burst" checked> Burst the first
                <input type="number" id="slr-burstn" min="1" max="${MAX_BURST}" value="${DEFAULT_BURST}"> with no wait</label>
            <label><input type="checkbox" id="slr-auto"> Keep going through all following pages</label>
            <label><input type="checkbox" id="slr-demo"> Skip titles containing "Demo"</label>
            <div id="slr-status"></div>
            <button id="slr-start">Review and start</button><button id="slr-stop" disabled>Stop</button>`;
        document.body.appendChild(panel);

        ui.status = panel.querySelector('#slr-status');
        ui.start = panel.querySelector('#slr-start');
        ui.stop = panel.querySelector('#slr-stop');
        ui.burst = panel.querySelector('#slr-burst');
        ui.burstN = panel.querySelector('#slr-burstn');
        ui.auto = panel.querySelector('#slr-auto');
        ui.demo = panel.querySelector('#slr-demo');

        if (saved) {   // reflect the run being resumed
            ui.burst.checked = saved.capacity > 1;
            ui.burstN.value = saved.capacity;
            ui.auto.checked = !!saved.autoNext;
            ui.demo.checked = !!saved.skipDemos;
        }

        ui.start.addEventListener('click', onStart);
        ui.stop.addEventListener('click', onStop);
    }

    // ============================================================
    // TIMING
    // ============================================================

    const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

    // Clock-based wait (still correct when the browser throttles a background tab).
    // Resolves false if Stop was pressed.
    async function wait(ms, label) {
        const end = Date.now() + ms;
        let lastLog = 0;
        while (Date.now() < end) {
            if (stopRequested) return false;
            const left = Math.ceil((end - Date.now()) / 1000);
            setStatus(`${progress}\n${label} ${fmt(left)}`);
            if (Date.now() - lastLog >= 60000) {
                log('info', `⏳ ${label} ${fmt(left)}`);
                lastLog = Date.now();
            }
            await sleep(Math.min(1000, Math.max(0, end - Date.now())));
        }
        return !stopRequested;
    }

    // Token bucket: `capacity` removals can happen back-to-back, then one more
    // becomes available every DELAY_MS. Saved with the state, so it carries over
    // page loads and short pauses.
    function refill(s) {
        const now = Date.now();
        s.tokens = Math.min(s.capacity, s.tokens + (now - s.tokensAt) / DELAY_MS);
        s.tokensAt = now;
    }

    async function acquireToken(s) {
        for (;;) {
            refill(s);
            if (s.tokens >= 1) {
                s.tokens -= 1;
                store.save(s);
                return true;
            }
            store.save(s);
            if (!(await wait(Math.ceil((1 - s.tokens) * DELAY_MS), 'Next removal in'))) return false;
        }
    }

    // ============================================================
    // NETWORK
    // ============================================================

    // The page's own handler treats `success == 1` as OK and shows `success` as
    // the error code otherwise, so any other value is a failure.
    async function removeLicense(packageId) {
        const response = await fetch('https://store.steampowered.com/account/removelicense', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: `sessionid=${encodeURIComponent(g_sessionID)}&packageid=${encodeURIComponent(packageId)}`
        });

        if (response.status === 429) {
            throw Object.assign(new Error('HTTP 429'), { rateLimited: true });
        }
        if (!response.ok) {
            throw new Error(`HTTP ${response.status} ${response.statusText}`);
        }

        let data;
        try { data = await response.json(); }
        catch { throw new Error('Response was not JSON (logged out?)'); }

        const code = Number(data.success);
        if (code !== 1) {
            throw Object.assign(new Error(`Steam returned code ${data.success}`), {
                rateLimited: RATE_LIMIT_CODES.includes(code)
            });
        }
    }

    // ============================================================
    // RUN
    // ============================================================

    async function processPage(state) {
        const all = getRemovableLicenses();
        const toRemove = all.filter(l => !isSkipped(l, state) && !isKept(l, state.keep));
        const pi = pageInfo();
        const range = pi ? `${pi.from}-${pi.to}` : 'this page';

        state.stats.pages++;
        state.stats.skipped += all.length - toRemove.length;
        store.save(state);

        section(`📄 Licenses ${range}`);
        log('info', `${all.length} with a Remove link, ${toRemove.length} to remove, ${all.length - toRemove.length} skipped or kept.`);

        let fails = 0;
        let backoff = 0;

        for (let i = 0; i < toRemove.length;) {
            if (stopRequested) return 'stopped';
            const lic = toRemove[i];
            progress = `Licenses ${range}: ${i + 1}/${toRemove.length}`;

            if (!(await acquireToken(state))) return 'stopped';
            setStatus(`${progress}\nRemoving "${lic.title}"`);

            try {
                await removeLicense(lic.packageId);
                log('success', `✅ Removed: "${lic.title}" (package ${lic.packageId})`);
                state.stats.removed++;
                fails = 0;
                backoff = 0;
                i++;
                if (lic.row) { lic.row.style.opacity = '0.35'; lic.row.style.textDecoration = 'line-through'; }
            } catch (err) {
                if (err.rateLimited) {
                    backoff = Math.min(backoff + 1, MAX_BACKOFF_STEPS);
                    state.tokens = -backoff;           // forces (1 + backoff) x DELAY_MS before the retry
                    state.tokensAt = Date.now();
                    log('warn', `⚠️ Rate-limited (${err.message}). Retrying "${lic.title}" after a longer pause.`);
                    store.save(state);
                    continue;                          // same license again; not counted as failed
                }
                log('error', `❌ Failed: "${lic.title}" (package ${lic.packageId}) — ${err.message}`);
                state.stats.failed++;
                fails++;
                i++;
                if (fails >= MAX_CONSECUTIVE_FAILS) return 'too-many-failures';
            }

            store.save(state);
            refill(state);
            if (i < toRemove.length && state.tokens >= 1) await sleep(BURST_GAP_MS);
        }
        return 'done';
    }

    function finish(state, title) {
        section('📊 Summary');
        console.table({
            'Pages processed': state.stats.pages,
            'Removed': state.stats.removed,
            'Failed': state.stats.failed,
            'Skipped or kept': state.stats.skipped
        });
        log('success', title);
        setStatus(`${title}\nRemoved ${state.stats.removed}, failed ${state.stats.failed}, skipped or kept ${state.stats.skipped} across ${state.stats.pages} page(s).`);
        state.running = false;
        store.clear();
    }

    async function runLoop(state) {
        current = state;
        setRunningUI(true);

        const result = await processPage(state);

        if (result === 'stopped') {
            state.running = false;
            store.save(state);
            setStatus('Stopped. Nothing else will be removed.');
            log('warn', '🛑 Stopped by you.');
            setRunningUI(false);
            return;
        }
        if (result === 'too-many-failures') {
            state.running = false;
            store.save(state);
            const msg = `Stopped after ${MAX_CONSECUTIVE_FAILS} failures in a row. Check the console for Steam's reply; if these are demos, tick "Skip demos".`;
            setStatus(msg);
            log('error', msg);
            setRunningUI(false);
            return;
        }

        const next = document.querySelector('a.license_paginator_next');
        if (state.autoNext && next) {
            store.save(state);
            progress = `Page done (${state.stats.removed} removed so far)`;
            if (!(await wait(PAGE_GAP_MS, 'Loading the next page in'))) {
                state.running = false;
                store.save(state);
                setStatus('Stopped before loading the next page.');
                setRunningUI(false);
                return;
            }
            location.href = next.href;   // the script resumes on the new page
            return;
        }

        finish(state, state.autoNext ? '🎉 Reached the last page.' : '🎉 Page finished.');
        setRunningUI(false);
    }

    // ============================================================
    // PANEL ACTIONS
    // ============================================================

    function onStop() {
        stopRequested = true;
        if (current) { current.running = false; store.save(current); }
        setStatus('Stopping...');
    }

    async function onStart() {
        if (busy) return;
        busy = true;
        stopRequested = false;
        try {
            const burstN = Math.min(MAX_BURST, Math.max(1, parseInt(ui.burstN.value, 10) || DEFAULT_BURST));
            const capacity = ui.burst.checked ? burstN : 1;
            const state = {
                running: false,
                keep: [],
                capacity,
                tokens: capacity,
                tokensAt: Date.now(),
                autoNext: ui.auto.checked,
                skipDemos: ui.demo.checked,
                stats: { removed: 0, failed: 0, skipped: 0, pages: 0 },
                startedAt: Date.now()
            };

            section('🔍 Scanning licenses');
            const all = getRemovableLicenses();
            const skipped = all.filter(l => isSkipped(l, state));
            const candidates = all.filter(l => !isSkipped(l, state));
            log('info', `Found ${all.length} license(s) with a Remove link on this page.`);

            if (skipped.length) {
                section('🧹 Auto-filtered');
                console.table(skipped.map(toTableRow));
            }
            if (candidates.length) {
                section('📋 Removal candidates');
                console.table(candidates.map(toTableRow));
            } else if (!state.autoNext) {
                setStatus('Nothing to remove on this page.');
                return;
            }

            if (candidates.length) {
                const input = prompt(
                    `${candidates.length} license(s) on this page are ready to remove (see the console table).\n\n` +
                    `To KEEP some, paste their package ID or app ID, comma-separated (e.g. 2448340, 17801).\n` +
                    `With "keep going" ticked, this list also applies to every following page.\n\n` +
                    `Leave blank and click OK to remove ALL of them.\n` +
                    `Click Cancel to abort without removing anything.`
                );
                if (input === null) {
                    log('warn', '🛑 Cancelled. No licenses were removed.');
                    setStatus('Cancelled. Nothing was removed.');
                    return;
                }
                state.keep = input.split(',').map(s => s.trim()).filter(Boolean);

                const seen = new Set(candidates.flatMap(l => [l.packageId, ...l.appIds]));
                const notHere = state.keep.filter(id => !seen.has(id));
                if (notHere.length) log('info', `Not on this page (fine if they appear later): ${notHere.join(', ')}`);
            }

            if (state.autoNext) {
                const pi = pageInfo();
                const left = pi ? pi.total - pi.from + 1 : 0;
                const days = Math.ceil(left * DELAY_MS / 86400000);
                const ok = confirm(
                    `"Keep going" is ON.\n\n` +
                    `The script will keep removing licenses on every following page, loading each page by itself, ` +
                    `until the last page or until you press Stop.\n` +
                    (left ? `\nUp to ${left.toLocaleString()} licenses remain from this page onward. ` +
                            `At one removal per ${DELAY_MS / 60000} min that is up to about ${days} days with this tab open ` +
                            `(less if many are kept or skipped).\n` : '') +
                    `\nContinue?`
                );
                if (!ok) {
                    log('warn', '🛑 Cancelled. No licenses were removed.');
                    setStatus('Cancelled. Nothing was removed.');
                    return;
                }
            }

            state.running = true;
            store.save(state);
            section('🚀 Starting removal');
            await runLoop(state);
        } finally {
            busy = false;
        }
    }

    // ============================================================
    // MAIN
    // ============================================================

    async function main() {
        banner();

        const saved = store.load();
        const resumable = !!(saved && saved.running && Date.now() - (saved.updatedAt || 0) < RESUME_WINDOW_MS);
        if (saved && saved.running && !resumable) {
            saved.running = false;
            store.save(saved);
            log('warn', 'A saved run is older than 2 hours, so it was not resumed. Click Start to begin again.');
        }

        buildPanel(resumable ? saved : null);

        const pageOk = typeof g_sessionID !== 'undefined' && document.querySelector('.account_table');
        if (!pageOk) {
            if (resumable) {
                current = saved;
                setRunningUI(true);
                if (await wait(60000, 'The page did not load properly. Reloading in')) location.reload();
                else { saved.running = false; store.save(saved); setStatus('Stopped.'); setRunningUI(false); }
            } else {
                setStatus('Open this page while logged in to Steam.');
                log('error', 'g_sessionID or the licenses table was not found. Make sure you are logged in on the licenses page.');
            }
            return;
        }

        if (resumable) {
            busy = true;
            current = saved;
            setRunningUI(true);
            progress = `Resuming (${saved.stats.removed} removed so far)`;
            log('info', `Resuming the saved run (${saved.stats.removed} removed so far). Press Stop within ${RESUME_GRACE_S}s to cancel.`);
            if (await wait(RESUME_GRACE_S * 1000, 'Resuming in')) {
                await runLoop(saved);
            } else {
                saved.running = false;
                store.save(saved);
                setStatus('Cancelled. The saved run was stopped.');
                setRunningUI(false);
            }
            busy = false;
            return;
        }

        const n = getRemovableLicenses().length;
        setStatus(`${n} license(s) with a Remove link on this page.\nTip: open the first page to cover the whole list.`);
    }

    await main();
})();

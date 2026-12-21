const { ipcRenderer } = require('electron');
const { THEMES, applyTheme } = require('./themes');
const launchParams = new URLSearchParams(window.location.search);
const API_ROOT = `http://127.0.0.1:${launchParams.get('port') || 5000}/api`;
const API_BASE = `${API_ROOT}/torrents`;
const DEFAULT_DOWNLOAD_DIR = launchParams.get('downloadsDir') || '';
document.body.classList.add(`platform-${process.platform}`);

function svgIcon(name) {
    return `<svg class="ico" aria-hidden="true"><use href="#i-${name}"/></svg>`;
}

// Only touches the DOM when the text really changed
function setText(el, text) {
    if (el.textContent !== text) el.textContent = text;
}

// DOM Elements
const torrentList = document.getElementById('torrent-list');
const emptyState = document.getElementById('empty-state');
const addTorrentBtn = document.getElementById('add-torrent-btn');
const addMagnetBtn = document.getElementById('add-magnet-btn');
const magnetModal = document.getElementById('magnet-modal');
const modalOverlay = document.getElementById('modal-overlay');
const closeModals = document.querySelectorAll('.close-modal');
const submitMagnet = document.getElementById('submit-magnet');
const magnetUriInput = document.getElementById('magnet-uri');
const outputDirInput = document.getElementById('output-dir');
const browseDirBtn = document.getElementById('browse-dir-btn');
const navItems = document.querySelectorAll('.nav-item');
const pageTitle = document.getElementById('page-title');
const searchInput = document.querySelector('.search-box input');

let currentTab = 'all';
let allTorrents = [];
let selectedTorrentId = null;
let searchQuery = '';
let isBackendOnline = false;
let pollTimer = null;
let isPolling = false;

// Speed tracking: stores previous snapshot for delta computation
let prevSnapshots = {}; // { id: { completedPieces, timestamp, totalSize } }

// ─── Search ───
if (searchInput) {
    searchInput.addEventListener('input', (e) => {
        searchQuery = e.target.value.toLowerCase().trim();
        renderTorrents();
    });
}

// ─── Tab Logic ───
navItems.forEach(item => {
    item.addEventListener('click', () => {
        navItems.forEach(ni => ni.classList.remove('active'));
        item.classList.add('active');
        currentTab = item.dataset.tab;
        pageTitle.textContent = item.querySelector('.nav-label').textContent;
        renderTorrents();
    });
});

// ─── Add Torrent (File) ───
addTorrentBtn.addEventListener('click', async () => {
    try {
        const filePath = await ipcRenderer.invoke('open-file-dialog');
        if (!filePath) return;
        const dirPath = await ipcRenderer.invoke('open-directory-dialog');
        if (!dirPath) return;

        const response = await fetch(`${API_BASE}/download`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ path: filePath, outputDir: dirPath })
        });
        if (response.ok) {
            showToast('Torrent added', 'success');
            refreshTorrents();
        } else {
            showToast("Couldn't add the torrent. The file may be damaged.", 'error');
        }
    } catch (error) {
        console.error('Add torrent error:', error);
        showToast("Couldn't reach the download engine", 'error');
    }
});

// ─── Dialogs ───
function showModal(modal) {
    modal.classList.add('visible');
    modalOverlay.classList.add('visible');
}

function hideModals() {
    document.querySelectorAll('.modal.visible').forEach(modal => modal.classList.remove('visible'));
    modalOverlay.classList.remove('visible');
}

closeModals.forEach(btn => btn.addEventListener('click', hideModals));
modalOverlay.addEventListener('click', hideModals);
document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    hideContextMenu();
    hideModals();
});

// ─── Magnet Dialog ───
function openMagnetDialog(uri, dir) {
    if (uri) magnetUriInput.value = uri;
    if (dir || !outputDirInput.value) outputDirInput.value = dir || DEFAULT_DOWNLOAD_DIR;
    hideModals();
    showModal(magnetModal);
    magnetUriInput.focus();
}

addMagnetBtn.addEventListener('click', () => openMagnetDialog());
[magnetUriInput, outputDirInput].forEach(input => input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') submitMagnet.click();
}));

// ─── Settings Dialog ───
const settingsModal = document.getElementById('settings-modal');
const themeOptions = document.getElementById('theme-options');

function createThemeOption(id, name, colors) {
    const btn = document.createElement('button');
    btn.className = 'theme-option';
    btn.setAttribute('role', 'radio');
    btn.dataset.theme = id;
    btn.innerHTML = `<span class="theme-side">${colors ? '<span class="theme-dot"></span>' : svgIcon('monitor')}</span>
        <span class="theme-name">${name}</span>${svgIcon('tick')}`;
    if (colors) {
        btn.style.background = colors.bg;
        btn.style.color = colors.text;
        btn.querySelector('.theme-side').style.background = colors.sidebar;
        btn.querySelector('.theme-dot').style.background = colors.accentFill;
    }
    return btn;
}

themeOptions.append(
    createThemeOption('system', 'System'),
    ...THEMES.map(t => createThemeOption(t.id, t.name, t.colors))
);

function markActiveTheme(theme) {
    for (const opt of themeOptions.children) {
        const active = opt.dataset.theme === theme;
        opt.classList.toggle('active', active);
        opt.setAttribute('aria-checked', String(active));
    }
}

document.getElementById('settings-btn').addEventListener('click', async () => {
    const settings = await ipcRenderer.invoke('get-settings');
    markActiveTheme(settings.theme);
    document.getElementById('app-version').textContent = `v${settings.version}`;
    showModal(settingsModal);
});

themeOptions.addEventListener('click', (e) => {
    const opt = e.target.closest('.theme-option');
    if (!opt) return;
    markActiveTheme(opt.dataset.theme);
    ipcRenderer.invoke('set-theme', opt.dataset.theme);
});

// Sent after a choice above, and when the system switches between light and dark
ipcRenderer.on('theme-changed', (event, id) => applyTheme(id, document.documentElement));

document.getElementById('project-link').addEventListener('click', () => {
    ipcRenderer.invoke('open-project-page');
});

// ─── Options (seeding, bufferbloat control, run in background) ───
// These are handled by the engine. The text is what their switch in the sidebar shows while it is on.
const OPTIONS = {
    seeding: status => status.uploadBytesPerSecond > 0 ? `On, ↑ ${formatSpeed(status.uploadBytesPerSecond)}`
        : status.torrents > 0 ? `On, sharing ${status.torrents}`
        : 'On, nothing yet',
    bufferbloat: status => status.unavailable ? "On, can't measure lag"
        : status.latencyMs ? `On, ${Math.round(status.latencyMs)} ms latency`
        : 'On'
};
const optionOn = { seeding: false, bufferbloat: false, background: false };

function renderOption(name, status) {
    document.querySelectorAll(`[data-option="${name}"]`).forEach(el => {
        el.setAttribute('aria-checked', String(optionOn[name]));
        const state = el.querySelector('.switch-state');
        if (state) setText(state, !optionOn[name] ? 'Off' : status ? OPTIONS[name](status) : 'On');
    });
}

async function setOption(name, enabled) {
    optionOn[name] = enabled;
    renderOption(name);
    try {
        if (name in OPTIONS) {
            const res = await fetch(`${API_ROOT}/network/${name}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ enabled })
            });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
        }
        await ipcRenderer.invoke('set-option', name, enabled);
    } catch (error) {
        console.error(`Could not switch ${name}:`, error);
        optionOn[name] = !enabled;
        renderOption(name);
        showToast("Couldn't reach the download engine", 'error');
    }
}

async function refreshOptions() {
    for (const name of Object.keys(OPTIONS)) {
        if (!optionOn[name]) continue;
        try {
            const res = await fetch(`${API_ROOT}/network/${name}`);
            if (res.ok) renderOption(name, await res.json());
        } catch { /* the next poll tries again */ }
    }
}

document.querySelectorAll('[data-option]').forEach(el =>
    el.addEventListener('click', () => setOption(el.dataset.option, !optionOn[el.dataset.option])));
ipcRenderer.invoke('get-settings').then(settings => {
    for (const name of Object.keys(optionOn)) {
        optionOn[name] = settings[name];
        renderOption(name);
    }
});

browseDirBtn.addEventListener('click', async () => {
    const dirPath = await ipcRenderer.invoke('open-directory-dialog');
    if (dirPath) outputDirInput.value = dirPath;
});

submitMagnet.addEventListener('click', async () => {
    const magnetUri = magnetUriInput.value.trim();
    const outputDir = outputDirInput.value.trim();
    if (!magnetUri) {
        magnetUriInput.focus();
        return;
    }

    submitMagnet.disabled = true;
    submitMagnet.textContent = 'Adding…';

    try {
        const response = await fetch(`${API_BASE}/download`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ magnet: magnetUri, outputDir: outputDir })
        });

        // On failure the dialog stays open, so the link can be corrected
        if (response.ok) {
            hideModals();
            magnetUriInput.value = '';
            showToast('Torrent added', 'success');
            refreshTorrents();
        } else {
            showToast("Couldn't add this link. Check that it's a complete magnet link.", 'error');
        }
    } catch (error) {
        console.error('Submit magnet error:', error);
        showToast("Couldn't reach the download engine", 'error');
    } finally {
        submitMagnet.disabled = false;
        submitMagnet.textContent = 'Add torrent';
    }
});

let hasEverConnected = false;

async function fetchTorrents() {
    try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 15000);

        const response = await fetch(API_BASE, { signal: controller.signal });
        clearTimeout(timeout);

        if (!response.ok) throw new Error('Response not OK');
        const data = await response.json();

        // Once connected, stay connected permanently
        if (!hasEverConnected) {
            hasEverConnected = true;
            isBackendOnline = true;
            updateConnectionStatus(true);
        }
        return data;
    } catch (error) {
        // Only show "Connecting..." during initial startup, before we've ever gotten a response
        // Once backend has responded at least once, never flip status back
        return null;
    }
}

async function refreshTorrents() {
    if (isPolling) return; // prevent overlapping requests
    isPolling = true;

    try {
        const data = await fetchTorrents();
        if (data === null) {
            isPolling = false;
            return; // backend unreachable, keep stale data
        }

        const now = Date.now();

        // Compute speeds by comparing with previous snapshot
        data.forEach(t => {
            const prev = prevSnapshots[t.id];
            if (prev && prev.totalPieces > 0) {
                const dtSeconds = (now - prev.timestamp) / 1000;
                if (dtSeconds > 0 && t.totalSize > 0 && t.status === 'Downloading') {
                    const pieceSize = t.totalSize / t.totalPieces;
                    const deltaPieces = t.completedPieces - prev.completedPieces;
                    const current = Math.max(0, (deltaPieces * pieceSize) / dtSeconds);
                    // Pieces finish in bursts, so average over a few seconds to keep the numbers steady
                    t._speed = prev.speed > 0 ? prev.speed * 0.75 + current * 0.25 : current;
                    if (t._speed < 512) t._speed = 0;

                    const remaining = t.totalSize - (t.completedPieces * pieceSize);
                    t._eta = t._speed > 0 ? remaining / t._speed : -1;
                } else {
                    t._speed = 0;
                    t._eta = -1;
                }
            } else {
                t._speed = 0;
                t._eta = -1;
            }

            prevSnapshots[t.id] = {
                completedPieces: t.completedPieces,
                totalPieces: t.totalPieces,
                totalSize: t.totalSize,
                speed: t._speed,
                timestamp: now
            };
        });

        // Remove snapshots for torrents that no longer exist
        const currentIds = new Set(data.map(t => t.id));
        for (const key of Object.keys(prevSnapshots)) {
            if (!currentIds.has(key)) delete prevSnapshots[key];
        }

        allTorrents = data;
        renderTorrents();
        renderSidebar();
        updateDetails();
        refreshOptions();
    } finally {
        isPolling = false;
    }
}

// ─── Torrent State ───
// What a torrent is doing, as shown in the list: { kind (color), label, icon }
function describe(t) {
    const status = t.status || '';
    if (status.startsWith('Error')) return { kind: 'error', label: 'Error', icon: 'alert' };
    if (t.seeding) return { kind: 'completed', label: 'Seeding', icon: 'arrow-up' };
    if (status === 'Completed' || t.progress >= 100) return { kind: 'completed', label: 'Completed', icon: 'tick' };
    if (status === 'Stopped') return { kind: 'stopped', label: 'Stopped', icon: 'pause' };
    if (status === 'Queued') return { kind: 'waiting', label: 'Queued', icon: 'layers' };
    if (t.name === 'Initializing...') return { kind: 'waiting', label: 'Finding peers', icon: 'search' };
    if (status.startsWith('Starting')) return { kind: 'waiting', label: 'Starting', icon: 'arrow' };
    return { kind: 'downloading', label: 'Downloading', icon: 'arrow' };
}

const isRunning = t => ['downloading', 'waiting'].includes(describe(t).kind);
const displayName = t => (!t.name || t.name === 'Initializing...') ? 'New torrent' : t.name;
const uploadText = t => t.uploadSpeed > 0 ? `↑ ${formatSpeed(t.uploadSpeed)}` : '';
const downloadedBytes = t => t.totalPieces > 0 ? t.completedPieces * (t.totalSize / t.totalPieces) : 0;

// ─── Filtering ───
function matchesTab(t, tab) {
    if (tab === 'downloading') return isRunning(t);
    if (tab === 'completed') return describe(t).kind === 'completed';
    return true;
}

function getFilteredTorrents() {
    return allTorrents.filter(t => matchesTab(t, currentTab)
        && (!searchQuery || displayName(t).toLowerCase().includes(searchQuery)));
}

function renderSidebar() {
    navItems.forEach(item => {
        const count = allTorrents.filter(t => matchesTab(t, item.dataset.tab)).length;
        setText(item.querySelector('.nav-count'), count ? String(count) : '');
    });
    const total = allTorrents.reduce((sum, t) => sum + (t._speed || 0), 0);
    setText(document.getElementById('total-speed'), formatSpeed(total) || '0 B/s');
}

function renderEmptyState(isEmpty) {
    emptyState.hidden = !isEmpty;
    if (!isEmpty) return;
    const [title, text] = !hasEverConnected ? ['Starting up', 'Your torrents appear here as soon as the engine is ready.']
        : searchQuery ? ['No matches', `Nothing here is called “${searchQuery}”.`]
        : currentTab === 'downloading' ? ['Nothing downloading', 'Torrents in progress show up here.']
        : currentTab === 'completed' ? ['Nothing finished yet', 'Completed torrents show up here.']
        : ['No torrents yet', 'Add a torrent file or paste a magnet link to start downloading.'];
    setText(document.getElementById('empty-title'), title);
    setText(document.getElementById('empty-text'), text);
}

// ─── List Rendering ───
// Rows are built once and then only updated where something changed.
const rowMap = new Map(); // id -> { row, ...cells }

function createRow(id) {
    const row = document.createElement('tr');
    row.tabIndex = 0;
    row.innerHTML = `
        <td><div class="name-cell">
            <div class="ring">
                <svg class="ring-svg" viewBox="0 0 36 36" aria-hidden="true">
                    <circle class="ring-track" cx="18" cy="18" r="16"/>
                    <circle class="ring-value empty" cx="18" cy="18" r="16" pathLength="100"/>
                </svg>
                ${svgIcon('arrow')}
            </div>
            <div class="name-body"><div class="name-text"></div><div class="name-sub"></div></div>
        </div></td>
        <td><span class="status-text"></span></td>
        <td class="col-num cell-progress"></td>
        <td class="col-num"></td>
        <td class="col-num col-eta"></td>
        <td class="col-num"></td>`;
    row.addEventListener('click', () => selectRow(id));
    row.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') selectRow(id);
        if (e.key === 'Delete') confirmRemove(id, false);
    });
    row.addEventListener('contextmenu', (e) => showContextMenu(e, id));

    const [, , progress, speed, eta, peers] = row.children;
    const find = selector => row.querySelector(selector);
    return {
        row, progress, speed, eta, peers,
        ring: find('.ring'), ringValue: find('.ring-value'), icon: find('.ring .ico use'),
        name: find('.name-text'), sub: find('.name-sub'), status: find('.status-text')
    };
}

function renderTorrents() {
    const filtered = getFilteredTorrents();
    const visibleIds = new Set(filtered.map(t => t.id));
    renderEmptyState(filtered.length === 0);

    for (const [id, { row }] of rowMap) {
        if (visibleIds.has(id)) continue;
        rowMap.delete(id);
        if (filtered.length === 0) {
            row.remove();
        } else {
            row.classList.add('removing');
            setTimeout(() => row.remove(), 180);
        }
    }

    let previous = null;
    filtered.forEach(t => {
        let cells = rowMap.get(t.id);
        if (!cells) {
            cells = createRow(t.id);
            rowMap.set(t.id, cells);
        }

        const { kind, label, icon } = describe(t);
        const progress = kind === 'completed' ? 100 : (t.progress || 0);
        const hasSize = t.totalSize > 0;

        cells.row.classList.toggle('selected', selectedTorrentId === t.id);
        const ringClass = `ring kind-${kind}`;
        if (cells.ring.className !== ringClass) cells.ring.className = ringClass;
        cells.ringValue.classList.toggle('empty', progress <= 0);
        cells.ringValue.style.strokeDashoffset = 100 - progress;
        if (cells.icon.getAttribute('href') !== `#i-${icon}`) cells.icon.setAttribute('href', `#i-${icon}`);

        setText(cells.name, displayName(t));
        cells.name.title = displayName(t);
        setText(cells.sub, !hasSize ? (kind === 'waiting' ? 'Getting details from peers' : 'Size unknown')
            : kind === 'completed' ? formatBytes(t.totalSize)
            : `${formatBytes(downloadedBytes(t))} of ${formatBytes(t.totalSize)}`);
        cells.status.className = `status-text kind-${kind}`;
        cells.status.title = t.status || '';
        setText(cells.status, label);
        setText(cells.progress, hasSize ? formatPercent(progress) : '');
        setText(cells.speed, t.seeding ? uploadText(t) : formatSpeed(t._speed));
        setText(cells.eta, t._eta > 0 ? formatDuration(t._eta) : '');
        setText(cells.peers, isRunning(t) || t.seeding ? String(t.activePeers) : '');

        const expected = previous ? previous.nextElementSibling : torrentList.firstElementChild;
        if (expected !== cells.row) torrentList.insertBefore(cells.row, expected);
        previous = cells.row;
    });
}

// ─── Selection & Details ───
function selectRow(id) {
    selectedTorrentId = (selectedTorrentId === id) ? null : id; // toggle
    for (const [rowId, { row }] of rowMap) {
        row.classList.toggle('selected', rowId === selectedTorrentId);
    }
    updateDetails();
}

const detail = id => document.getElementById(`d-${id}`);

function updateDetails() {
    const t = allTorrents.find(torrent => torrent.id === selectedTorrentId);
    document.getElementById('details').hidden = !t;
    if (!t) return;

    const { kind, label } = describe(t);
    const progress = kind === 'completed' ? 100 : (t.progress || 0);
    const downloaded = kind === 'completed' ? t.totalSize : downloadedBytes(t);

    setText(detail('name'), displayName(t));
    setText(detail('location'), kind === 'error' ? t.status : (t.outputDir || ''));
    detail('fill').style.width = `${progress}%`;
    detail('fill').className = `details-fill kind-${kind}`;
    detail('status').className = `kind-${kind}`;
    setText(detail('status'), label);
    setText(detail('downloaded'), formatBytes(downloaded));
    setText(detail('remaining'), formatBytes(t.totalSize - downloaded));
    setText(detail('speed'), (t.seeding ? uploadText(t) : formatSpeed(t._speed)) || '0 B/s');
    setText(detail('eta-label'), t.seeding ? 'Uploaded' : 'Time left');
    setText(detail('eta'), t.seeding ? formatBytes(t.uploaded) : t._eta > 0 ? formatDuration(t._eta) : '–');
    setText(detail('peers'), String(t.activePeers));
    setText(detail('pieces'), `${t.completedPieces} of ${t.totalPieces}`);

    const toggle = detail('toggle');
    const action = isRunning(t) ? 'stop' : 'resume';
    toggle.hidden = kind === 'completed';
    if (toggle.dataset.action !== action) {
        toggle.dataset.action = action;
        toggle.innerHTML = action === 'stop' ? `${svgIcon('pause')} Stop` : `${svgIcon('play')} Resume`;
    }
}

detail('toggle').addEventListener('click', (e) => setRunning(selectedTorrentId, e.currentTarget.dataset.action === 'resume'));
detail('folder').addEventListener('click', () => openFolder(allTorrents.find(t => t.id === selectedTorrentId)));
detail('remove').addEventListener('click', () => confirmRemove(selectedTorrentId, false));

// ─── Actions ───
async function setRunning(id, running) {
    try {
        const res = await fetch(`${API_BASE}/${id}/${running ? 'resume' : 'stop'}`, { method: 'POST' });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        refreshTorrents();
    } catch (error) {
        console.error('Resume/stop error:', error);
        showToast(running ? "Couldn't resume the torrent" : "Couldn't stop the torrent", 'error');
    }
}

function confirmRemove(id, deleteData) {
    const torrent = allTorrents.find(t => t.id === id);
    if (!torrent) return;
    const name = displayName(torrent);
    if (deleteData) {
        showConfirmDialog('Delete torrent and files?', `“${name}” and everything it downloaded will be deleted from your disk. This can't be undone.`,
            'Delete files', () => removeTorrent(id, true));
    } else {
        showConfirmDialog('Remove torrent?', `“${name}” leaves the list. Downloaded files stay on your disk.`,
            'Remove', () => removeTorrent(id, false));
    }
}

async function openFolder(torrent) {
    if (!torrent?.outputDir) return;
    const error = await ipcRenderer.invoke('open-folder', torrent.outputDir, torrent.dataPath);
    if (error) showToast("Couldn't open the folder. It may have been moved.", 'error');
}

async function removeTorrent(id, deleteData = false) {
    try {
        const res = await fetch(`${API_BASE}/${id}?deleteData=${deleteData}`, { method: 'DELETE' });
        if (res.ok) {
            showToast(deleteData ? 'Torrent and files deleted' : 'Torrent removed', 'success');
            if (selectedTorrentId === id) selectedTorrentId = null;
            refreshTorrents();
        } else {
            showToast("Couldn't remove the torrent", 'error');
        }
    } catch (e) {
        showToast("Couldn't reach the download engine", 'error');
    }
}

// ─── Context Menu ───
const contextMenu = document.getElementById('context-menu');
let contextTorrentId = null;

function showContextMenu(e, torrentId) {
    e.preventDefault();
    contextTorrentId = torrentId;

    const torrent = allTorrents.find(t => t.id === torrentId);
    if (!torrent) return;

    // Show/hide resume vs stop based on current status
    const resumeBtn = contextMenu.querySelector('[data-action="resume"]');
    const stopBtn = contextMenu.querySelector('[data-action="stop"]');
    
    resumeBtn.style.display = isRunning(torrent) || describe(torrent).kind === 'completed' ? 'none' : 'flex';
    stopBtn.style.display = isRunning(torrent) ? 'flex' : 'none';

    // Position the menu
    contextMenu.style.display = 'block';
    
    const menuWidth = contextMenu.offsetWidth;
    const menuHeight = contextMenu.offsetHeight;
    let x = e.clientX;
    let y = e.clientY;

    // Keep menu within viewport
    if (x + menuWidth > window.innerWidth) x = window.innerWidth - menuWidth - 5;
    if (y + menuHeight > window.innerHeight) y = window.innerHeight - menuHeight - 5;

    contextMenu.style.left = x + 'px';
    contextMenu.style.top = y + 'px';
}

function hideContextMenu() {
    contextMenu.style.display = 'none';
    contextTorrentId = null;
}

// Close context menu on click anywhere else
document.addEventListener('click', hideContextMenu);
document.addEventListener('contextmenu', (e) => {
    // Close if right-clicking outside a torrent row
    if (!e.target.closest('.torrent-table tbody tr')) {
        hideContextMenu();
    }
});

// Context menu actions
contextMenu.addEventListener('click', (e) => {
    const btn = e.target.closest('.ctx-item');
    if (!btn || !contextTorrentId) return;

    const action = btn.dataset.action;
    const id = contextTorrentId;
    hideContextMenu();

    switch (action) {
        case 'resume':
        case 'stop':
            setRunning(id, action === 'resume');
            break;
        case 'open-folder': {
            openFolder(allTorrents.find(t => t.id === id));
            break;
        }
        case 'remove':
            confirmRemove(id, false);
            break;
        case 'remove-data':
            confirmRemove(id, true);
            break;
    }
});

// ─── Connection Status ───
function updateConnectionStatus(online) {
    document.querySelector('.status-dot').classList.toggle('online', online);
    document.querySelector('.engine-status').textContent = online ? 'Engine running' : 'Starting engine…';
}

// ─── Confirm Dialog ───
function showConfirmDialog(title, text, confirmLabel, onConfirm) {
    document.getElementById('confirm-modal')?.remove();
    const modal = document.createElement('div');
    modal.id = 'confirm-modal';
    modal.className = 'modal';
    modal.setAttribute('role', 'alertdialog');
    modal.setAttribute('aria-modal', 'true');
    modal.innerHTML = `
        <div class="modal-header"><h3></h3></div>
        <div class="modal-body"><p class="confirm-text"></p></div>
        <div class="modal-footer">
            <button class="btn btn-secondary">Cancel</button>
            <button class="btn btn-danger"></button>
        </div>`;
    // Set as text, never as HTML: torrent names come from the network
    modal.querySelector('h3').textContent = title;
    modal.querySelector('.confirm-text').textContent = text;
    const [cancel, confirm] = modal.querySelectorAll('button');
    confirm.textContent = confirmLabel;
    cancel.addEventListener('click', hideModals);
    confirm.addEventListener('click', () => {
        hideModals();
        onConfirm();
    });
    document.body.appendChild(modal);
    modal.offsetHeight; // lay out once, so the opening transition runs
    showModal(modal);
    cancel.focus();
}

// ─── Toast Notifications ───
function showToast(message, type = 'info') {
    let container = document.getElementById('toast-container');
    if (!container) {
        container = document.createElement('div');
        container.id = 'toast-container';
        document.body.appendChild(container);
    }

    const toast = document.createElement('div');
    toast.className = `toast toast-${type}`;
    toast.innerHTML = svgIcon(type === 'success' ? 'check' : type === 'error' ? 'alert' : 'magnet');
    toast.append(message);
    container.appendChild(toast);

    // Trigger animation
    requestAnimationFrame(() => toast.classList.add('visible'));

    setTimeout(() => {
        toast.classList.remove('visible');
        toast.addEventListener('transitionend', () => toast.remove());
    }, type === 'error' ? 5000 : 2500);
}

// ─── Formatters ───
function formatBytes(bytes) {
    if (!bytes || bytes === 0) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    const value = bytes / Math.pow(k, i);
    return value.toFixed(i === 0 || value >= 100 ? 0 : 1) + ' ' + sizes[i];
}

function formatPercent(value) {
    // Rounded down, so it never shows 100% before it is done
    return value >= 100 ? '100%' : (Math.floor(value * 10) / 10).toFixed(1) + '%';
}

function formatSpeed(bytesPerSecond) {
    if (!bytesPerSecond || bytesPerSecond <= 0) return '';
    return formatBytes(bytesPerSecond) + '/s';
}

function formatDuration(seconds) {
    if (!seconds || seconds <= 0 || !isFinite(seconds)) return '∞';
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = Math.floor(seconds % 60);
    if (h > 0) return `${h}h ${m}m`;
    if (m > 0) return `${m}m ${s}s`;
    return `${s}s`;
}

// ─── Incoming Magnet Links from OS ───
ipcRenderer.on('magnet-uri', (event, data) => {
  const uri = typeof data === 'string' ? data : data.uri;
  const defaultDir = data.defaultDir || DEFAULT_DOWNLOAD_DIR;
  if (uri) {
    openMagnetDialog(uri, defaultDir);
    showToast('Magnet link received. Choose a folder and add it.', 'info');
  }
});

// ─── Startup ───
updateConnectionStatus(false);
renderTorrents();
refreshTorrents();
pollTimer = setInterval(refreshTorrents, 1000);

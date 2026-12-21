// Seeding activity window: upload speed over time, who downloaded from us and which pieces.
// Loaded after renderer.js and uses its helpers. Peer data comes from the network, so it is
// only ever written as text, never as HTML.

const activityModal = document.getElementById('activity-modal');
const activityChart = document.getElementById('activity-chart');
const activityTooltip = document.getElementById('activity-tooltip');
const rangeButtons = activityModal.querySelectorAll('[data-range]');
const listButtons = activityModal.querySelectorAll('[data-list]');
const MAX_ROWS = 200;
const MAP_CELLS = 120;

// Minutes shown, and minutes averaged into one point
const RANGES = {
    hour: { minutes: 60, step: 1, label: 'the last hour' },
    day: { minutes: 24 * 60, step: 10, label: 'the last 24 hours' }
};

let activityRange = 'hour';
let activityList = 'peers';
let activityHistory = { peers: [], samples: [], recentPieces: [] };
let activityPoints = [];
let activityFocus = null; // index of the point under the pointer or chosen by keyboard
let openPeer = null;      // key of the peer whose pieces are shown

// ─── Data ───
function buildPoints() {
    const { minutes, step } = RANGES[activityRange];
    const nowSeconds = Date.now() / 1000;
    const lastBucket = Math.floor(nowSeconds / 60 / step);
    const count = minutes / step;
    const points = Array.from({ length: count }, (_, i) => {
        const start = (lastBucket - count + 1 + i) * step * 60;
        // The newest bucket isn't over yet, so it is averaged over the time that has passed
        const seconds = Math.max(5, Math.min(step * 60, nowSeconds - start));
        return { start, seconds, bytes: 0, peers: 0 };
    });
    for (const sample of activityHistory.samples) {
        const point = points[Math.floor(sample.minute / step) - (lastBucket - count + 1)];
        if (!point) continue;
        point.bytes += sample.bytes;
        point.peers = Math.max(point.peers, sample.peers);
    }
    return points.map(p => ({ ...p, rate: p.bytes / p.seconds }));
}

// Rounds up to a clean axis maximum such as 200 KB/s or 5 MB/s
function niceMax(rate) {
    const unit = 1024 ** Math.max(1, Math.floor(Math.log(Math.max(rate, 1024)) / Math.log(1024)));
    const value = rate / unit;
    const power = 10 ** Math.floor(Math.log10(Math.max(value, 1)));
    const nice = [1, 2, 4, 5, 10].map(n => n * power).find(n => n >= value);
    return Math.max(nice * unit, 10 * 1024);
}

const clockTime = seconds => new Date(seconds * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

function timeAgo(iso) {
    const minutes = Math.floor((Date.now() - new Date(iso)) / 60000);
    if (minutes < 1) return 'Just now';
    if (minutes < 60) return `${minutes} min ago`;
    if (minutes < 24 * 60) return `${Math.floor(minutes / 60)} h ago`;
    return new Date(iso).toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' });
}

// ─── Chart ───
const PLOT = { height: 170, left: 72, right: 10, top: 12, bottom: 26 };

function svgNode(name, attributes, text) {
    const node = document.createElementNS('http://www.w3.org/2000/svg', name);
    for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
    if (text !== undefined) node.textContent = text;
    return node;
}

function plotGeometry() {
    const width = activityChart.clientWidth;
    const max = niceMax(Math.max(...activityPoints.map(p => p.rate)));
    const plotWidth = width - PLOT.left - PLOT.right;
    const base = PLOT.height - PLOT.bottom;
    return {
        width, max, base,
        x: i => PLOT.left + plotWidth * i / (activityPoints.length - 1),
        y: rate => base - (base - PLOT.top) * rate / max
    };
}

function renderChart() {
    activityPoints = buildPoints();
    const hasData = activityPoints.some(p => p.bytes > 0);
    document.getElementById('activity-empty').hidden = hasData;
    setText(document.getElementById('activity-empty'), `No uploads in ${RANGES[activityRange].label}`);

    const { width, max, base, x, y } = plotGeometry();
    if (width === 0) return;
    activityChart.setAttribute('viewBox', `0 0 ${width} ${PLOT.height}`);
    const nodes = [];

    for (const share of hasData ? [0, 0.5, 1] : [0]) {
        const lineY = Math.round(y(max * share)) + 0.5;
        nodes.push(svgNode('line', { class: 'chart-grid', x1: PLOT.left, x2: width - PLOT.right, y1: lineY, y2: lineY }));
        if (hasData) nodes.push(svgNode('text', { class: 'chart-label', x: PLOT.left - 10, y: lineY + 4, 'text-anchor': 'end' },
            share === 0 ? '0' : formatSpeed(max * share)));
    }

    const last = activityPoints.length - 1;
    for (const share of [0, 0.25, 0.5, 0.75, 1]) {
        const i = Math.round(last * share);
        nodes.push(svgNode('text', {
            class: 'chart-label', x: x(i), y: PLOT.height - 6,
            'text-anchor': share === 0 ? 'start' : share === 1 ? 'end' : 'middle'
        }, share === 1 ? 'Now' : clockTime(activityPoints[i].start)));
    }

    if (hasData) {
        const line = activityPoints.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)} ${y(p.rate).toFixed(1)}`).join('');
        nodes.push(svgNode('path', { class: 'chart-area', d: `${line}L${x(last)} ${base}L${x(0)} ${base}Z` }));
        nodes.push(svgNode('path', { class: 'chart-line', d: line }));
        if (activityFocus !== null) {
            const px = x(activityFocus);
            nodes.push(svgNode('line', { class: 'chart-crosshair', x1: px, x2: px, y1: PLOT.top, y2: base }));
            nodes.push(svgNode('circle', { class: 'chart-dot', cx: px, cy: y(activityPoints[activityFocus].rate), r: 4 }));
        }
    }
    activityChart.replaceChildren(...nodes);

    const peak = Math.max(...activityPoints.map(p => p.rate));
    activityChart.setAttribute('aria-label', hasData
        ? `Upload speed over ${RANGES[activityRange].label}, peak ${formatSpeed(peak)}. Use the arrow keys to read values.`
        : `No uploads in ${RANGES[activityRange].label}`);
    renderTooltip(hasData);
}

function renderTooltip(hasData) {
    activityTooltip.hidden = !hasData || activityFocus === null;
    if (activityTooltip.hidden) return;
    const point = activityPoints[activityFocus];
    const step = RANGES[activityRange].step;
    setText(activityTooltip.querySelector('strong'), formatSpeed(point.rate) || '0 B/s');
    setText(activityTooltip.querySelector('.tip-peers'), `${point.peers} ${point.peers === 1 ? 'peer' : 'peers'} connected`);
    setText(activityTooltip.querySelector('.tip-time'), step === 1 ? clockTime(point.start)
        : `${clockTime(point.start)} to ${clockTime(point.start + step * 60)}`);

    const { x, width } = plotGeometry();
    const tipWidth = activityTooltip.offsetWidth;
    const px = x(activityFocus);
    activityTooltip.style.left = `${px + tipWidth + 14 > width ? px - tipWidth - 12 : px + 12}px`;
}

function focusPoint(index) {
    activityFocus = index === null ? null : Math.max(0, Math.min(activityPoints.length - 1, index));
    renderChart();
}

activityChart.addEventListener('pointermove', (e) => {
    const { x } = plotGeometry();
    const left = activityChart.getBoundingClientRect().left;
    focusPoint(Math.round((e.clientX - left - x(0)) / (x(1) - x(0))));
});
activityChart.addEventListener('pointerleave', () => focusPoint(null));
activityChart.addEventListener('blur', () => focusPoint(null));
activityChart.addEventListener('keydown', (e) => {
    const step = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
    if (!step) return;
    e.preventDefault();
    focusPoint(activityFocus === null ? activityPoints.length - 1 : activityFocus + step);
});

// ─── Pieces ───
// Piece numbers a peer received, from the bitfield the engine keeps (base64, first piece in the highest bit)
function takenPieces(peer) {
    const bytes = Uint8Array.from(atob(peer.pieces || ''), c => c.charCodeAt(0));
    const taken = [];
    for (let i = 0; i < peer.pieceCount; i++) {
        if (bytes[i >> 3] & (0x80 >> (i & 7))) taken.push(i);
    }
    return taken;
}

// "1 to 46, 60, 72 to 80". Pieces are counted from 1 for people.
function describePieces(taken) {
    const ranges = [];
    for (const piece of taken) {
        const current = ranges[ranges.length - 1];
        if (current && current[1] === piece - 1) current[1] = piece;
        else ranges.push([piece, piece]);
    }
    const shown = ranges.slice(0, 12).map(([from, to]) => from === to ? `${from + 1}` : `${from + 1} to ${to + 1}`);
    return shown.join(', ') + (ranges.length > 12 ? ` and ${ranges.length - 12} more ranges` : '');
}

// A strip across the whole torrent; each cell is filled by the share of its pieces the peer took
function pieceMap(peer, taken) {
    const cells = Math.min(peer.pieceCount, MAP_CELLS);
    const filled = new Array(cells).fill(0);
    const size = new Array(cells).fill(0);
    const cellOf = piece => Math.floor(piece * cells / peer.pieceCount);
    for (let i = 0; i < peer.pieceCount; i++) size[cellOf(i)]++;
    for (const piece of taken) filled[cellOf(piece)]++;

    const map = document.createElement('div');
    map.className = 'piece-map';
    map.setAttribute('role', 'img');
    map.setAttribute('aria-label', `${taken.length} of ${peer.pieceCount} pieces taken`);
    map.append(...filled.map((count, i) => {
        const cell = document.createElement('span');
        const fill = document.createElement('i');
        fill.style.opacity = count / size[i];
        cell.append(fill);
        return cell;
    }));
    return map;
}

// ─── Lists ───
function tableRow(...cells) {
    const row = document.createElement('tr');
    for (const [text, className = '', title = ''] of cells) {
        const td = document.createElement('td');
        td.textContent = text;
        td.className = className;
        td.title = title;
        row.append(td);
    }
    return row;
}

const peerKey = peer => `${peer.address}|${peer.torrent}|${peer.firstSeen}`;

function togglePeer(key) {
    openPeer = openPeer === key ? null : key;
    renderLists();
}

function renderPeerRows() {
    const focused = document.activeElement?.dataset?.peer;
    const rows = activityHistory.peers.slice(0, MAX_ROWS).flatMap(peer => {
        const key = peerKey(peer);
        const taken = takenPieces(peer);
        const row = tableRow(
            [peer.address, 'peer-address'],
            [peer.client],
            [peer.torrent, '', peer.torrent],
            [peer.pieceCount ? `${taken.length} of ${peer.pieceCount}` : '0', 'col-num'],
            [formatBytes(peer.bytes), 'col-num'],
            [peer.connected ? 'Connected' : timeAgo(peer.lastSeen), peer.connected ? 'col-num kind-completed' : 'col-num',
                `First seen ${new Date(peer.firstSeen).toLocaleString()}`]);
        row.className = 'peer-row';
        row.tabIndex = 0;
        row.dataset.peer = key;
        row.setAttribute('aria-expanded', String(openPeer === key));
        row.addEventListener('click', () => togglePeer(key));
        row.addEventListener('keydown', (e) => { if (e.key === 'Enter') togglePeer(key); });
        if (openPeer !== key) return [row];

        const details = document.createElement('tr');
        details.className = 'peer-pieces';
        const cell = document.createElement('td');
        cell.colSpan = 6;
        const text = document.createElement('p');
        text.textContent = taken.length ? `Pieces ${describePieces(taken)}` : 'No complete piece yet';
        if (peer.pieceCount) cell.append(pieceMap(peer, taken));
        cell.append(text);
        details.append(cell);
        return [row, details];
    });
    const body = document.getElementById('activity-peer-rows');
    body.replaceChildren(...rows);
    if (focused) rows.find(r => r.dataset.peer === focused)?.focus();
}

function renderPieceRows() {
    document.getElementById('activity-piece-rows').replaceChildren(...activityHistory.recentPieces.map(entry => tableRow(
        [new Date(entry.time).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit' })],
        [entry.address, 'peer-address'],
        [entry.torrent, '', entry.torrent],
        [String(entry.piece + 1), 'col-num'])));
}

function renderLists() {
    const { peers } = activityHistory;
    const hasPeers = peers.length > 0;
    document.getElementById('activity-peers').hidden = !hasPeers || activityList !== 'peers';
    document.getElementById('activity-pieces').hidden = !hasPeers || activityList !== 'pieces';
    document.getElementById('activity-list-head').hidden = !hasPeers;
    document.getElementById('activity-no-peers').hidden = hasPeers;
    if (activityList === 'peers') renderPeerRows();
    else renderPieceRows();

    setText(document.getElementById('a-now'), String(peers.filter(p => p.connected).length));
    setText(document.getElementById('a-people'), String(new Set(peers.map(p => p.address)).size));
    setText(document.getElementById('a-total'), formatBytes(peers.reduce((sum, p) => sum + p.bytes, 0)));
}

// ─── Window ───
async function refreshActivity() {
    try {
        const [status, history] = await Promise.all(['network/seeding', 'network/seeding/history'].map(async path => {
            const res = await fetch(`${API_ROOT}/${path}`);
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            return res.json();
        }));
        activityHistory = history;
        setText(document.getElementById('a-speed'), formatSpeed(status.uploadBytesPerSecond) || '0 B/s');
        renderLists();
        renderChart();
    } catch (error) {
        console.error('Seeding activity error:', error);
    }
}

function openActivity() {
    showModal(activityModal);
    renderLists();
    renderChart();
    refreshActivity();
}

document.getElementById('activity-btn').addEventListener('click', openActivity);
setInterval(() => {
    if (activityModal.classList.contains('visible')) refreshActivity();
}, 2000);
window.addEventListener('resize', () => {
    if (activityModal.classList.contains('visible')) renderChart();
});

const markPressed = (buttons, chosen) => buttons.forEach(b => b.setAttribute('aria-pressed', String(b === chosen)));

rangeButtons.forEach(btn => btn.addEventListener('click', () => {
    activityRange = btn.dataset.range;
    markPressed(rangeButtons, btn);
    focusPoint(null);
}));

listButtons.forEach(btn => btn.addEventListener('click', () => {
    activityList = btn.dataset.list;
    markPressed(listButtons, btn);
    renderLists();
}));

document.getElementById('activity-clear').addEventListener('click', () => {
    hideModals();
    showConfirmDialog('Clear seeding history?', "The graph and the lists of peers and pieces will be erased. Your torrents and files aren't affected.",
        'Clear history', async () => {
            try {
                const res = await fetch(`${API_ROOT}/network/seeding/history`, { method: 'DELETE' });
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                openPeer = null;
                openActivity();
            } catch (error) {
                console.error('Clear history error:', error);
                showToast("Couldn't clear the history", 'error');
            }
        });
});

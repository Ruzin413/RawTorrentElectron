// Color themes, shared by the main process (window chrome) and the page.
//
// Each theme lists a handful of colors from one published palette. Everything else is derived,
// and text colors are nudged lighter or darker until they are readable on every surface they
// appear on (WCAG AA), because several palettes use very faint secondary text.
//
// Columns: sidebar, bg, raised, line, text, text2, text3, accent, ok, warn, danger[, selected sidebar item]
const PALETTES = [
    ['light', 'Light', false, '#dbeafe', '#ffffff', '#f3f7fd', '#dbe6f4', '#12213a', '#43567a', '#667896', '#3b82f6', '#12805c', '#a86400', '#d3343f', '#bfdbfe'],
    ['dark', 'Dark', true, '#142555', '#0e1c3d', '#172a55', '#223a6e', '#e8f0fd', '#a8bce0', '#8299c4', '#3b82f6', '#4fd1a0', '#f2bd5c', '#ff7b82', '#1e3a8a'],

    // Catppuccin
    ['latte', 'Latte', false, '#e6e9ef', '#eff1f5', '#e6e9ef', '#ccd0da', '#4c4f69', '#5c5f77', '#6c6f85', '#1e66f5', '#40a02b', '#df8e1d', '#d20f39'],
    ['mocha', 'Mocha', true, '#181825', '#1e1e2e', '#313244', '#45475a', '#cdd6f4', '#bac2de', '#a6adc8', '#cba6f7', '#a6e3a1', '#f9e2af', '#f38ba8'],
    // Rosé Pine
    ['dawn', 'Rosé Dawn', false, '#f2e9e1', '#faf4ed', '#f2e9e1', '#dfdad9', '#464261', '#797593', '#9893a5', '#b4637a', '#286983', '#ea9d34', '#b4637a'],
    ['rosepine', 'Rosé Pine', true, '#16141f', '#191724', '#26233a', '#403d52', '#e0def4', '#908caa', '#6e6a86', '#ebbcba', '#9ccfd8', '#f6c177', '#eb6f92'],
    // Solarized
    ['solarized-light', 'Solarized Light', false, '#eee8d5', '#fdf6e3', '#eee8d5', '#ded8c5', '#586e75', '#657b83', '#839496', '#268bd2', '#859900', '#b58900', '#dc322f'],
    ['solarized-dark', 'Solarized Dark', true, '#00212b', '#002b36', '#073642', '#154652', '#93a1a1', '#839496', '#657b83', '#2aa198', '#859900', '#b58900', '#dc322f'],
    // Gruvbox
    ['gruvbox-light', 'Gruvbox Light', false, '#ebdbb2', '#fbf1c7', '#ebdbb2', '#d5c4a1', '#3c3836', '#504945', '#7c6f64', '#af3a03', '#79740e', '#b57614', '#9d0006'],
    ['gruvbox-dark', 'Gruvbox Dark', true, '#1d2021', '#282828', '#3c3836', '#504945', '#ebdbb2', '#d5c4a1', '#a89984', '#fe8019', '#b8bb26', '#fabd2f', '#fb4934'],
    // Everforest
    ['everforest-light', 'Everforest Light', false, '#efebd4', '#fdf6e3', '#f4f0d9', '#e0dcc7', '#5c6a72', '#829181', '#939f91', '#8da101', '#35a77c', '#dfa000', '#f85552'],
    ['everforest-dark', 'Everforest Dark', true, '#232a2e', '#2d353b', '#3d484d', '#475258', '#d3c6aa', '#9da9a0', '#859289', '#a7c080', '#83c092', '#dbbc7f', '#e67e80'],

    ['nord', 'Nord', true, '#2e3440', '#343b49', '#3b4252', '#4c566a', '#eceff4', '#d8dee9', '#a9b3c6', '#88c0d0', '#a3be8c', '#ebcb8b', '#bf616a'],
    ['dracula', 'Dracula', true, '#21222c', '#282a36', '#44475a', '#44475a', '#f8f8f2', '#c9cbdb', '#6272a4', '#bd93f9', '#50fa7b', '#ffb86c', '#ff5555'],
    ['tokyo-night', 'Tokyo Night', true, '#16161e', '#1a1b26', '#292e42', '#3b4261', '#c0caf5', '#a9b1d6', '#737aa2', '#7aa2f7', '#9ece6a', '#e0af68', '#f7768e'],
    ['kanagawa', 'Kanagawa', true, '#16161d', '#1f1f28', '#2a2a37', '#363646', '#dcd7ba', '#c8c093', '#727169', '#7e9cd8', '#98bb6c', '#e6c384', '#ff5d62'],
    ['one-dark', 'One Dark', true, '#21252b', '#282c34', '#3b4048', '#3e4452', '#abb2bf', '#abb2bf', '#5c6370', '#61afef', '#98c379', '#e5c07b', '#e06c75']
];

const rgb = hex => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
const toHex = channels => '#' + channels.map(c => Math.round(c).toString(16).padStart(2, '0')).join('');

function mix(a, b, amount) {
    const to = rgb(b);
    return toHex(rgb(a).map((c, i) => c + (to[i] - c) * amount));
}

function luminance(hex) {
    const [r, g, b] = rgb(hex).map(c => {
        c /= 255;
        return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a, b) {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
}

// Moves a color toward white (dark themes) or black (light themes) until it reads on all surfaces
function readable(color, surfaces, ratio, dark) {
    for (let step = 0; step <= 1; step += 0.02) {
        const candidate = mix(color, dark ? '#ffffff' : '#000000', step);
        if (surfaces.every(s => contrast(candidate, s) >= ratio)) return candidate;
    }
    return dark ? '#ffffff' : '#000000';
}

// Button fill plus its label: white on a deepened fill in light themes, near-black on a bright one in dark themes
function filled(color, dark) {
    if (dark) {
        const label = mix(color, '#000000', 0.88);
        return [readable(color, [label], 4.6, true), label];
    }
    return [readable(color, ['#ffffff'], 4.6, false), '#ffffff'];
}

function buildTheme([id, name, dark, sidebar, bg, raised, line, text, text2, text3, accent, ok, warn, danger, selected]) {
    const tint = mix(bg, accent, 0.13);
    const sidebarTint = selected || mix(sidebar, accent, 0.16);
    const surfaces = [sidebar, bg, raised, tint, sidebarTint];
    const [accentFill, onAccent] = filled(accent, dark);
    const [dangerFill, onDanger] = filled(danger, dark);
    return {
        id, name, dark,
        colors: {
            sidebar, bg, raised, line, tint, sidebarTint,
            track: mix(bg, text, 0.14),
            text: readable(text, surfaces, 7, dark),
            text2: readable(text2, surfaces, 5.2, dark),
            text3: readable(text3, surfaces, 4.5, dark),
            accent: readable(accent, surfaces, 4.5, dark),
            accentMark: readable(accent, surfaces, 3, dark), // progress rings and bars, which need less contrast than text
            ok: readable(ok, surfaces, 4.5, dark),
            warn: readable(warn, surfaces, 4.5, dark),
            danger: readable(danger, surfaces, 4.5, dark),
            accentFill, onAccent, dangerFill, onDanger
        }
    };
}

const THEMES = PALETTES.map(buildTheme);

const isThemeSetting = id => id === 'system' || THEMES.some(t => t.id === id);

// "system" follows the operating system; anything unknown falls back to Light
function resolveTheme(setting, systemIsDark) {
    const id = setting === 'system' ? (systemIsDark ? 'dark' : 'light') : setting;
    return THEMES.find(t => t.id === id) || THEMES[0];
}

function applyTheme(id, root) {
    const theme = resolveTheme(id, false);
    root.style.colorScheme = theme.dark ? 'dark' : 'light';
    root.classList.toggle('dark', theme.dark);
    for (const [key, value] of Object.entries(theme.colors)) {
        root.style.setProperty('--' + key.replace(/[A-Z]/g, c => '-' + c.toLowerCase()), value);
    }
}

module.exports = { THEMES, isThemeSetting, resolveTheme, applyTheme, contrast };

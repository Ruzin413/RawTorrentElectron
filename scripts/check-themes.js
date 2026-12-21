// Fails when a theme has text that is hard to read on any surface it is used on (WCAG AA, 4.5:1)
const { THEMES, contrast } = require('../themes');

let failed = false;
for (const { name, colors: c } of THEMES) {
    const surfaces = [c.sidebar, c.bg, c.raised, c.tint, c.sidebarTint];
    const pairs = ['text', 'text2', 'text3', 'accent', 'ok', 'warn', 'danger']
        .flatMap(key => surfaces.map(s => [key, c[key], s]))
        .concat([['accent button', c.onAccent, c.accentFill], ['danger button', c.onDanger, c.dangerFill]]);
    const [key, , , lowest] = pairs.map(p => [...p, contrast(p[1], p[2])]).sort((a, b) => a[3] - b[3])[0];
    const ok = lowest >= 4.5;
    if (!ok) failed = true;
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${name.padEnd(17)} lowest ${lowest.toFixed(2)}:1 (${key})`);
}
process.exit(failed ? 1 : 0);

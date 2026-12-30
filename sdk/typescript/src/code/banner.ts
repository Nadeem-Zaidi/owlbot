// The "GLUON CODE" title shown when gluon-code starts (block letters).
// Picks a layout that fits the terminal: one line, two lines, or plain text.

const LETTERS: Record<string, string[]> = {
    G: [" ██████╗ ", "██╔════╝ ", "██║  ███╗", "██║   ██║", "╚██████╔╝", " ╚═════╝ "],
    U: ["██╗   ██╗", "██║   ██║", "██║   ██║", "██║   ██║", "╚██████╔╝", " ╚═════╝ "],
    N: ["███╗   ██╗", "████╗  ██║", "██╔██╗ ██║", "██║╚██╗██║", "██║ ╚████║", "╚═╝  ╚═══╝"],
    O: [" ██████╗ ", "██╔═══██╗", "██║   ██║", "██║   ██║", "╚██████╔╝", " ╚═════╝ "],
    L: ["██╗     ", "██║     ", "██║     ", "██║     ", "███████╗", "╚══════╝"],
    C: [" ██████╗", "██╔════╝", "██║     ", "██║     ", "╚██████╗", " ╚═════╝"],
    D: ["██████╗ ", "██╔══██╗", "██║  ██║", "██║  ██║", "██████╔╝", "╚═════╝ "],
    E: ["███████╗", "██╔════╝", "█████╗  ", "██╔══╝  ", "███████╗", "╚══════╝"],
};

// One word as 6 rows of block letters.
export function blockWord(word: string): string[] {
    const rows = ["", "", "", "", "", ""];
    for (const ch of word) {
        const glyph = LETTERS[ch];
        if (!glyph) throw new Error(`No block letter for "${ch}"`);
        glyph.forEach((g, i) => { rows[i] += g; });
    }
    return rows;
}

// columns: the terminal width. paintA/paintB colour "GLUON" and "CODE".
export function banner(columns: number, paintA: (s: string) => string = (s) => s, paintB: (s: string) => string = (s) => s): string {
    const gluon = blockWord("GLUON");
    const code = blockWord("CODE");
    const width = (rows: string[]) => Math.max(...rows.map((r) => r.length));
    if (columns >= width(gluon) + 1 + width(code)) {
        return gluon.map((r, i) => paintA(r) + " " + paintB(code[i])).join("\n");
    }
    if (columns >= width(gluon)) {
        return [...gluon.map(paintA), ...code.map(paintB)].join("\n");
    }
    return paintA("GLUON") + " " + paintB("CODE");
}

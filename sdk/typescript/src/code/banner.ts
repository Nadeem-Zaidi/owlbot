// The "OWLBOT CODE" title shown when owlbot-code starts (block letters).
// Picks a layout that fits the terminal: one line, two lines, or plain text.

const LETTERS: Record<string, string[]> = {
    O: [" ██████╗ ", "██╔═══██╗", "██║   ██║", "██║   ██║", "╚██████╔╝", " ╚═════╝ "],
    W: ["██╗    ██╗", "██║    ██║", "██║ █╗ ██║", "██║███╗██║", "╚███╔███╔╝", " ╚══╝╚══╝ "],
    L: ["██╗     ", "██║     ", "██║     ", "██║     ", "███████╗", "╚══════╝"],
    B: ["██████╗ ", "██╔══██╗", "██████╔╝", "██╔══██╗", "██████╔╝", "╚═════╝ "],
    T: ["████████╗", "╚══██╔══╝", "   ██║   ", "   ██║   ", "   ██║   ", "   ╚═╝   "],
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

// columns: the terminal width. paintA/paintB colour "OWLBOT" and "CODE".
export function banner(columns: number, paintA: (s: string) => string = (s) => s, paintB: (s: string) => string = (s) => s): string {
    const owl = blockWord("OWLBOT");
    const code = blockWord("CODE");
    const width = (rows: string[]) => Math.max(...rows.map((r) => r.length));
    if (columns >= width(owl) + 1 + width(code)) {
        return owl.map((r, i) => paintA(r) + " " + paintB(code[i])).join("\n");
    }
    if (columns >= width(owl)) {
        return [...owl.map(paintA), ...code.map(paintB)].join("\n");
    }
    return paintA("OWLBOT") + " " + paintB("CODE");
}

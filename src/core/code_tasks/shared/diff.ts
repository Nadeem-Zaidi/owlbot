// A short, readable view of a change for the approval prompt: the lines that
// differ (common lines at the start and end trimmed), "-" removed, "+" added.
const MAX_SHOWN = 80;
const CONTEXT = 2;

export function changeSummary(before: string, after: string): string {
    const a = before === "" ? [] : before.replace(/\r\n/g, "\n").split("\n");
    const b = after.replace(/\r\n/g, "\n").split("\n");
    let start = 0;
    while (start < a.length && start < b.length && a[start] === b[start]) start++;
    let endA = a.length;
    let endB = b.length;
    while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }

    const from = Math.max(0, start - CONTEXT);
    const lines: string[] = [`@@ line ${start + 1}${a.length ? "" : " (new file)"} — ${endA - start} removed, ${endB - start} added`];
    for (let i = from; i < start; i++) lines.push(`  ${a[i]}`);
    for (let i = start; i < endA; i++) lines.push(`- ${a[i]}`);
    for (let i = start; i < endB; i++) lines.push(`+ ${b[i]}`);
    for (let i = endA; i < Math.min(a.length, endA + CONTEXT); i++) lines.push(`  ${a[i]}`);
    if (lines.length > MAX_SHOWN + 1) {
        const hidden = lines.length - 1 - MAX_SHOWN;
        return [...lines.slice(0, MAX_SHOWN + 1), `… ${hidden} more line(s)`].join("\n");
    }
    return lines.join("\n");
}

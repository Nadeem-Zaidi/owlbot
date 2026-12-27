// Finds sensitive values in text: personal ids (Aadhaar, PAN), contact
// details, card numbers, bank codes, secrets (API keys, private keys) and
// terms the user listed themselves. Checksums (Verhoeff for Aadhaar, Luhn for
// cards) keep ordinary 12- and 16-digit numbers from being flagged.

export type DetectorId = "email" | "phone" | "aadhaar" | "pan" | "card" | "ifsc" | "secret";
export const DETECTORS: { id: DetectorId; label: string; tag: string }[] = [
    { id: "email", label: "Email addresses", tag: "EMAIL" },
    { id: "phone", label: "Phone numbers", tag: "PHONE" },
    { id: "aadhaar", label: "Aadhaar numbers", tag: "AADHAAR" },
    { id: "pan", label: "PAN numbers", tag: "PAN" },
    { id: "card", label: "Card numbers", tag: "CARD" },
    { id: "ifsc", label: "IFSC codes", tag: "IFSC" },
    { id: "secret", label: "API keys, tokens and private keys", tag: "SECRET" },
];

// A term the user wants kept private: a client's name, a project codename.
// `regex`: the pattern is a regular expression instead of plain text.
export type CustomTerm = { label: string; pattern: string; regex?: boolean };

export type Finding = { start: number; end: number; value: string; tag: string };

// Verhoeff tables.
const VD = [[0,1,2,3,4,5,6,7,8,9],[1,2,3,4,0,6,7,8,9,5],[2,3,4,0,1,7,8,9,5,6],[3,4,0,1,2,8,9,5,6,7],[4,0,1,2,3,9,5,6,7,8],[5,9,8,7,6,0,4,3,2,1],[6,5,9,8,7,1,0,4,3,2],[7,6,5,9,8,2,1,0,4,3],[8,7,6,5,9,3,2,1,0,4],[9,8,7,6,5,4,3,2,1,0]];
const VP = [[0,1,2,3,4,5,6,7,8,9],[1,5,7,6,2,8,3,0,9,4],[5,8,0,3,7,9,6,1,4,2],[8,9,1,6,0,4,3,5,2,7],[9,4,5,3,1,2,6,8,7,0],[4,2,8,6,5,7,3,9,0,1],[2,7,9,3,8,0,6,4,1,5],[7,0,4,6,9,1,3,2,5,8]];

export function verhoeff(digits: string): boolean {
    let c = 0;
    const d = digits.split("").reverse().map(Number);
    for (let i = 0; i < d.length; i++) c = VD[c][VP[i % 8][d[i]]];
    return c === 0;
}

export function luhn(digits: string): boolean {
    let sum = 0;
    let double = false;
    for (let i = digits.length - 1; i >= 0; i--) {
        let n = Number(digits[i]);
        if (double) { n *= 2; if (n > 9) n -= 9; }
        sum += n;
        double = !double;
    }
    return sum % 10 === 0;
}

const onlyDigits = (s: string) => s.replace(/\D/g, "");

type Rule = { id: DetectorId; re: RegExp; check?: (value: string) => boolean };
const RULES: Rule[] = [
    { id: "secret", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]+?-----END [A-Z ]*PRIVATE KEY-----/g },
    { id: "secret", re: /\b(?:sk|rk|pk)-(?:[a-z]+-)?[A-Za-z0-9_-]{20,}\b/g },
    { id: "secret", re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
    { id: "secret", re: /\b(?:ghp|gho|ghs|ghu|github_pat)_[A-Za-z0-9_]{20,}\b/g },
    { id: "secret", re: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g },
    { id: "secret", re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
    { id: "secret", re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g },
    { id: "email", re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g },
    { id: "card", re: /\b\d(?:[ -]?\d){12,18}\b/g, check: (v) => { const d = onlyDigits(v); return d.length >= 13 && d.length <= 19 && luhn(d) && !/^(\d)\1+$/.test(d); } },
    { id: "aadhaar", re: /\b[2-9]\d{3}[ -]?\d{4}[ -]?\d{4}\b/g, check: (v) => verhoeff(onlyDigits(v)) },
    { id: "pan", re: /\b[A-Z]{3}[ABCFGHLJPT][A-Z]\d{4}[A-Z]\b/g },
    { id: "ifsc", re: /\b[A-Z]{4}0[A-Z0-9]{6}\b/g },
    // +<country> numbers, and Indian mobiles (10 digits starting 6–9).
    { id: "phone", re: /(?<![\w+])(?:\+\d{1,3}[ -]?)?(?:\(?\d{2,5}\)?[ -]?)?\d{3,5}[ -]?\d{4,5}\b/g, check: (v) => {
        const d = onlyDigits(v);
        if (v.trim().startsWith("+")) return d.length >= 10 && d.length <= 15;
        return d.length === 10 && /^[6-9]/.test(d) || (d.length === 12 && d.startsWith("91") && /^[6-9]/.test(d.slice(2)));
    } },
];

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
export const tagOf = (label: string) => (label.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 20) || "PRIVATE");

export function customRegExp(t: CustomTerm): RegExp | null {
    if (!t.pattern?.trim()) return null;
    try {
        return t.regex ? new RegExp(t.pattern, "gi") : new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(t.pattern.trim())}(?![\\p{L}\\p{N}])`, "giu");
    } catch {
        return null;
    }
}

// Every sensitive value in `text`, left to right, without overlaps (the
// earlier rule wins: secrets before emails before numbers).
export function findSensitive(text: string, o: { off?: string[]; custom?: CustomTerm[] } = {}): Finding[] {
    if (!text) return [];
    const off = new Set(o.off ?? []);
    const raw: (Finding & { order: number })[] = [];
    let order = 0;
    for (const t of o.custom ?? []) {
        const re = customRegExp(t);
        if (!re) continue;
        order++;
        for (const m of text.matchAll(re)) if (m[0]) raw.push({ start: m.index!, end: m.index! + m[0].length, value: m[0], tag: tagOf(t.label), order });
    }
    for (const r of RULES) {
        order++;
        if (off.has(r.id)) continue;
        const tag = DETECTORS.find((d) => d.id === r.id)!.tag;
        for (const m of text.matchAll(r.re)) {
            if (r.check && !r.check(m[0])) continue;
            raw.push({ start: m.index!, end: m.index! + m[0].length, value: m[0], tag, order });
        }
    }
    raw.sort((a, b) => a.order - b.order || a.start - b.start);
    const kept: Finding[] = [];
    for (const f of raw) {
        if (kept.some((k) => f.start < k.end && k.start < f.end)) continue;
        kept.push({ start: f.start, end: f.end, value: f.value, tag: f.tag });
    }
    return kept.sort((a, b) => a.start - b.start);
}

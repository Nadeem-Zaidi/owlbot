// The Owl Bot mascot, drawn inline (the panel's CSP allows no outside images).
// `id` keeps gradient ids unique when the owl appears more than once.
export function owl(size: number, id: string, opts: { blink?: boolean } = {}): string {
    const g = (n: string) => `${n}-${id}`;
    return `<svg xmlns="http://www.w3.org/2000/svg" class="owl${opts.blink ? " owl--blink" : ""}" width="${size}" height="${size}" viewBox="0 0 120 120" aria-hidden="true">
  <defs>
    <linearGradient id="${g("body")}" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#8b8cf8"/><stop offset="1" stop-color="#5b4fe0"/>
    </linearGradient>
    <linearGradient id="${g("wing")}" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#6d62ee"/><stop offset="1" stop-color="#4236c4"/>
    </linearGradient>
    <radialGradient id="${g("belly")}" cx=".5" cy=".35" r=".7">
      <stop offset="0" stop-color="#ffffff"/><stop offset="1" stop-color="#e3e4ff"/>
    </radialGradient>
  </defs>
  <ellipse cx="60" cy="112" rx="30" ry="4.5" fill="#000" opacity=".13"/>
  <!-- ear tufts -->
  <path d="M30 34 L22 9 L47 24 Z" fill="url(#${g("body")})"/>
  <path d="M90 34 L98 9 L73 24 Z" fill="url(#${g("body")})"/>
  <!-- body -->
  <path d="M60 16c26 0 40 19 40 45 0 27-17 45-40 45S20 88 20 61c0-26 14-45 40-45z" fill="url(#${g("body")})"/>
  <!-- wings -->
  <path d="M22 62c-6 12-3 27 8 35 3-11 3-24-1-35z" fill="url(#${g("wing")})"/>
  <path d="M98 62c6 12 3 27-8 35-3-11-3-24 1-35z" fill="url(#${g("wing")})"/>
  <!-- belly with little feathers -->
  <ellipse cx="60" cy="80" rx="23" ry="21" fill="url(#${g("belly")})"/>
  <path d="M51 76q3 3 6 0M63 76q3 3 6 0M57 84q3 3 6 0M51 92q3 3 6 0M63 92q3 3 6 0" stroke="#b9bbf5" stroke-width="2" fill="none" stroke-linecap="round"/>
  <!-- face -->
  <circle cx="44" cy="50" r="17" fill="#f4f4ff"/>
  <circle cx="76" cy="50" r="17" fill="#f4f4ff"/>
  <g class="owl__eyes">
    <circle cx="45" cy="51" r="10" fill="#1f1b4d"/>
    <circle cx="75" cy="51" r="10" fill="#1f1b4d"/>
    <circle cx="48.5" cy="47" r="3.6" fill="#fff"/>
    <circle cx="78.5" cy="47" r="3.6" fill="#fff"/>
    <circle cx="42" cy="55" r="1.6" fill="#fff" opacity=".8"/>
    <circle cx="72" cy="55" r="1.6" fill="#fff" opacity=".8"/>
  </g>
  <!-- cheeks and beak -->
  <ellipse cx="31" cy="63" rx="5" ry="3" fill="#ff8fb1" opacity=".55"/>
  <ellipse cx="89" cy="63" rx="5" ry="3" fill="#ff8fb1" opacity=".55"/>
  <path d="M55 61h10l-5 8z" fill="#ffb02e" stroke="#f08c00" stroke-width="1.2" stroke-linejoin="round"/>
  <!-- feet -->
  <path d="M48 103q2 5 4 0q2 5 4 0M64 103q2 5 4 0q2 5 4 0" stroke="#ffb02e" stroke-width="3" fill="none" stroke-linecap="round"/>
</svg>`;
}

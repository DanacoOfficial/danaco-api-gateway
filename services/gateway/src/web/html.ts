// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// https://github.com/DanacoOfficial | support@danaco-group.pl
//
// Module:           services/gateway/src/web/html.ts
// Responsibility:   HTML templating with escaping and the common page layout.
// Dependencies:     none
// Author:           Danaco Official
// Version:          0.2.0, 2026-12-05
// License:          see the LICENSE file or https://www.danaco-group.pl
// Moduł zawiera narzędzia do budowania stron HTML po stronie serwera: bezpieczne wstawianie wartości
// do szablonów z automatycznym ucieczkowaniem, wspólny układ strony oraz drobne elementy formularzy.

/** Klasa oznacza fragment HTML, który został już zbudowany bezpiecznie i nie wymaga ucieczkowania. */
class Raw {
  readonly value: string;

  constructor(value: string) {
    this.value = value;
  }

  /** Metoda zwraca zawartość fragmentu HTML jako tekst. */
  toString(): string {
    return this.value;
  }
}

/** Funkcja oznacza tekst jako zaufany fragment HTML; należy jej używać wyłącznie dla stałych napisów. */
function raw(value: string): Raw {
  return new Raw(value);
}

/** Funkcja zamienia znaki specjalne HTML na encje. */
function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/** Funkcja zamienia wartość wstawianą do szablonu HTML na tekst z ucieczką znaków specjalnych. */
function part(value: unknown): string {
  if (value instanceof Raw) return value.value;
  if (Array.isArray(value)) return value.map(part).join("");
  if (value === null || value === undefined || value === false) return "";
  return escapeHtml(value);
}

/** Funkcja jest znacznikiem szablonu: wartości wstawiane do szablonu są ucieczkowane, chyba że są fragmentami `Raw` albo tablicami takich fragmentów. */
function html(strings: TemplateStringsArray, ...values: unknown[]): Raw {
  let out = "";
  strings.forEach((text, index) => {
    out += text;
    if (index < values.length) out += part(values[index]);
  });
  return new Raw(out);
}

const STYLE = `
body{font-family:system-ui,sans-serif;margin:0;background:#f4f5f7;color:#1c1e21}
header{background:#14213d;color:#fff;padding:.6rem 1.2rem;display:flex;gap:1rem;align-items:center;flex-wrap:wrap}
header a{color:#fff;text-decoration:none;opacity:.85}header a:hover{opacity:1}header .spacer{flex:1}
main{max-width:70rem;margin:1.5rem auto;padding:0 1rem}
section,form.card{background:#fff;border-radius:.5rem;padding:1rem 1.2rem;margin-bottom:1rem;box-shadow:0 1px 3px rgba(0,0,0,.08)}
h1{font-size:1.4rem}h2{font-size:1.1rem;margin-top:0}
table{border-collapse:collapse;width:100%;font-size:.9rem}th,td{text-align:left;padding:.35rem .5rem;border-bottom:1px solid #e3e5e8;vertical-align:top}
label{display:block;margin:.5rem 0 .2rem;font-size:.9rem}
input,select{padding:.4rem;border:1px solid #b8bcc4;border-radius:.3rem;min-width:14rem}
button{padding:.4rem .9rem;border:0;border-radius:.3rem;background:#2b59c3;color:#fff;cursor:pointer}
button.danger{background:#b3261e}button.plain{background:#6b7280}
.flash{padding:.6rem .9rem;border-radius:.4rem;margin-bottom:1rem}.flash.ok{background:#dff5e1}.flash.error{background:#fde4e2}
code,pre{background:#eef0f3;padding:.1rem .3rem;border-radius:.2rem;word-break:break-all}
pre{padding:.6rem;white-space:pre-wrap}.inline{display:inline}.narrow{max-width:26rem;margin:3rem auto}
.muted{color:#6b7280}.row{display:flex;gap:.5rem;flex-wrap:wrap;align-items:end}
`;

/** Interfejs opisuje komunikat pokazywany nad treścią strony. */
interface Flash {
  kind: "ok" | "error";
  text: string;
}

/** Interfejs zawiera dane układu strony: tytuł, treść, opcjonalnie zalogowanego użytkownika i komunikat. */
interface PageOptions {
  title: string;
  body: Raw;
  user?: { email: string; isAdmin: boolean; csrf: string } | undefined;
  flash?: Flash | undefined;
  admin?: boolean;
  status?: number;
  headers?: Record<string, string>;
}

const ADMIN_LINKS: ReadonlyArray<[path: string, label: string]> = [
  ["/admin/users", "Użytkownicy"],
  ["/admin/invitations", "Zaproszenia"],
  ["/admin/tokens", "Tokeny"],
  ["/admin/providers", "Konta dostawców"],
  ["/admin/plans", "Plany i limity"],
  ["/admin/backends", "Zaplecza"],
  ["/admin/service-keys", "Klucze usług"],
  ["/admin/usage", "Zużycie"],
  ["/admin/audit", "Audyt"],
];

/** Funkcja buduje odpowiedź HTML z wspólnym układem strony. */
function page(options: PageOptions): Response {
  const nav = options.admin ? html`${ADMIN_LINKS.map(([path, label]) => html`<a href="${path}">${label}</a>`)}` : html``;
  const account = options.user
    ? html`<span class="spacer"></span><span>${options.user.email}</span>
        <form class="inline" method="post" action="/logout"><input type="hidden" name="csrf" value="${options.user.csrf}"><button class="plain">Wyloguj</button></form>`
    : html``;
  const flash = options.flash ? html`<div class="flash ${options.flash.kind}">${options.flash.text}</div>` : html``;
  const document = html`<!doctype html><html lang="pl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${options.title} · Brama Danaco</title><style>${raw(STYLE)}</style></head>
<body><header><strong>Brama Danaco</strong>${nav}${account}</header><main>${flash}${options.body}</main></body></html>`;
  return new Response(document.value, { status: options.status ?? 200, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", ...(options.headers ?? {}) } });
}

/** Funkcja zwraca ukryte pole formularza z tokenem CSRF. */
function csrfField(token: string): Raw {
  return html`<input type="hidden" name="csrf" value="${token}">`;
}

/** Funkcja formatuje czas w sekundach epoki jako datę i godzinę w strefie czasu uniwersalnego albo myślnik dla zera. */
function when(seconds: number): string {
  return seconds > 0 ? new Date(seconds * 1000).toISOString().replace("T", " ").slice(0, 16) + " UTC" : "—";
}

export { Raw, csrfField, escapeHtml, html, page, raw, when };
export type { Flash, PageOptions };

// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// Support: support@danaco-group.pl

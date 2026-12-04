// Mini client HTTP avec cookies et redirections manuelles (nécessaire pour le login SAML).

const UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";

export interface Cookie {
  name: string;
  value: string;
  domain: string;
  path: string;
}

export interface Reponse {
  url: string; // URL finale après redirections
  status: number;
  text: string;
}

export interface Options {
  form?: Record<string, string>; // si présent : POST x-www-form-urlencoded
  json?: unknown; // si présent : POST application/json
  headers?: Record<string, string>;
}

export class Session {
  private cookies: Cookie[] = [];

  async request(url: string, opts: Options = {}): Promise<Reponse> {
    let method = opts.form || opts.json !== undefined ? "POST" : "GET";
    let body: string | undefined = opts.form
      ? new URLSearchParams(opts.form).toString()
      : opts.json !== undefined
        ? JSON.stringify(opts.json)
        : undefined;
    let current = url;

    for (let i = 0; i < 20; i++) {
      const u = new URL(current);
      const headers: Record<string, string> = {
        "User-Agent": UA,
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "fr-FR,fr;q=0.9",
        ...opts.headers,
      };
      const cookie = this.cookieHeader(u);
      if (cookie) headers.Cookie = cookie;
      if (body !== undefined) {
        headers["Content-Type"] = opts.json !== undefined ? "application/json; charset=utf-8" : "application/x-www-form-urlencoded";
      }

      const res = await fetch(current, { method, headers, body, redirect: "manual" });
      this.store(u, res.headers.getSetCookie());

      if ([301, 302, 303, 307, 308].includes(res.status)) {
        const loc = res.headers.get("location");
        if (!loc) throw new Error(`Redirection sans destination (${current})`);
        current = new URL(loc, current).toString();
        if (res.status !== 307 && res.status !== 308) {
          method = "GET";
          body = undefined;
        }
        continue;
      }
      return { url: current, status: res.status, text: await res.text() };
    }
    throw new Error("Trop de redirections");
  }

  /** Cookies qui s'appliquent à ce site (pour les sauvegarder). */
  cookiesPour(u: URL): Cookie[] {
    return this.cookies.filter(
      (c) => (u.hostname === c.domain || u.hostname.endsWith("." + c.domain)) && u.pathname.startsWith(c.path),
    );
  }

  /** Recharge des cookies sauvegardés. */
  importer(cookies: Cookie[]): void {
    this.cookies = cookies.map((c) => ({ name: c.name, value: c.value, domain: c.domain, path: c.path }));
  }

  private cookieHeader(u: URL): string {
    return this.cookiesPour(u)
      .map((c) => `${c.name}=${c.value}`)
      .join("; ");
  }

  private store(u: URL, setCookies: string[]): void {
    for (const raw of setCookies) {
      const [pair, ...attrs] = raw.split(";").map((s) => s.trim());
      const eq = pair.indexOf("=");
      if (eq < 1) continue;
      const cookie: Cookie = {
        name: pair.slice(0, eq),
        value: pair.slice(eq + 1),
        domain: u.hostname,
        path: "/",
      };
      let expired = false;
      for (const a of attrs) {
        const [k, v = ""] = a.split("=");
        const key = k.toLowerCase();
        if (key === "domain") cookie.domain = v.replace(/^\./, "").toLowerCase();
        else if (key === "path") cookie.path = v || "/";
        else if (key === "max-age" && Number(v) <= 0) expired = true;
        else if (key === "expires" && new Date(v).getTime() < Date.now()) expired = true;
      }
      this.cookies = this.cookies.filter(
        (c) => !(c.name === cookie.name && c.domain === cookie.domain && c.path === cookie.path),
      );
      if (!expired) this.cookies.push(cookie);
    }
  }
}

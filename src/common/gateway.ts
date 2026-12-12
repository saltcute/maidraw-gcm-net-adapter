import { fetch, type Response } from "undici";

export const GATEWAY_ORIGIN = "https://lng-tgk-aime-gw.am-all.net/";
const GATEWAY_HOST = new URL(GATEWAY_ORIGIN).host;
const MAX_HOPS = 5;

function mergeSetCookie(cookies: Record<string, string>, res: Response) {
    const merged = { ...cookies };
    for (const cookie of res.headers.getSetCookie()) {
        const pair = cookie.split(";")[0];
        const i = pair.indexOf("=");
        if (i > 0) merged[pair.slice(0, i)] = pair.slice(i + 1);
    }
    return merged;
}

/**
 * Hide session tokens (`ssid`) when a URL ends up in an error message.
 */
export function redactUrl(url: URL | string | null | undefined) {
    if (!url) return "";
    const u = new URL(url.toString());
    if (u.searchParams.has("ssid")) u.searchParams.set("ssid", "...");
    return u.toString();
}

/**
 * After the SEGA ID form is posted, the common_auth gateway may bounce through
 * its own intermediate pages (e.g. `/common_auth/redirect?ssid=...`) before
 * handing off to the game site. Follow those hops, keeping the gateway cookies,
 * until the location leaves the gateway or points back at its login page
 * (which is how it reports a wrong SEGA ID/password).
 */
export async function followGatewayRedirects(
    res: Response,
    cookies: Record<string, string>,
    userAgent?: string,
): Promise<{ res: Response; location: URL | null; cookies: Record<string, string> }> {
    cookies = mergeSetCookie(cookies, res);
    let location = res.headers.get("location") ? new URL(res.headers.get("location") as string, GATEWAY_ORIGIN) : null;
    for (let hop = 0; hop < MAX_HOPS; hop++) {
        if (!location || location.host !== GATEWAY_HOST || location.pathname.includes("/common_auth/login")) break;
        res = await fetch(location, {
            headers: {
                ...(userAgent ? { "User-Agent": userAgent } : {}),
                referer: GATEWAY_ORIGIN,
                cookie: Object.entries(cookies)
                    .map(([k, v]) => `${k}=${v}`)
                    .join("; "),
            },
            redirect: "manual",
        });
        cookies = mergeSetCookie(cookies, res);
        const next = res.headers.get("location");
        // A gateway page that doesn't redirect (interstitial/error) — report where we stopped.
        if (!next) break;
        location = new URL(next, location);
    }
    return { res, location, cookies };
}

import { NextRequest } from "next/server";
import { encrypt } from "@/lib/session";

// Request/response helpers for calling route handlers directly.

export type TestUser = {
    id: string;
    email: string;
    name: string;
    role: "ADMIN" | "MARKET_MANAGER" | "WORKER";
    status: string;
    marketId: string | null;
    managedMarketId: string | null;
    hourlyWage: number | null;
};

export function makeUser(overrides: Partial<TestUser> = {}): TestUser {
    return {
        id: "worker-1",
        email: "worker@example.com",
        name: "Wendy Worker",
        role: "WORKER",
        status: "ACTIVE",
        marketId: "market-dfw",
        managedMarketId: null,
        hourlyWage: 20,
        ...overrides,
    };
}

export async function sessionToken(user: Pick<TestUser, "id" | "email" | "name" | "role">, expiresIn = "24h") {
    return encrypt({ user: { id: user.id, email: user.email, name: user.name, role: user.role } }, expiresIn);
}

type ReqOpts = {
    method?: string;
    body?: unknown;
    rawBody?: string; // sent verbatim — for malformed-JSON tests
    token?: string;
    cookieToken?: string;
    headers?: Record<string, string>;
};

export function makeRequest(path: string, opts: ReqOpts = {}): NextRequest {
    const headers = new Headers(opts.headers);
    if (opts.token) headers.set("Authorization", `Bearer ${opts.token}`);
    if (opts.cookieToken) headers.set("Cookie", `session=${opts.cookieToken}`);
    let body: string | undefined;
    if (opts.rawBody !== undefined) body = opts.rawBody;
    else if (opts.body !== undefined) {
        body = JSON.stringify(opts.body);
        headers.set("Content-Type", "application/json");
    }
    return new NextRequest(new URL(path, "http://localhost:3000"), {
        method: opts.method ?? (body !== undefined ? "POST" : "GET"),
        headers,
        body,
    });
}

export const params = <T extends Record<string, string>>(p: T) => ({ params: Promise.resolve(p) });

export async function json(res: Response) {
    const text = await res.text();
    try {
        return JSON.parse(text);
    } catch {
        return text;
    }
}

// getSession() reads next/headers, which only exists inside a real Next request. Route
// tests that hit getSession-based handlers mock next/headers with this and point it at
// the request under test via setCurrentRequest().
let current: NextRequest | null = null;
export function setCurrentRequest(req: NextRequest) {
    current = req;
}
export const nextHeadersMock = {
    cookies: async () => ({
        get: (name: string) => {
            const v = current?.cookies.get(name)?.value;
            return v === undefined ? undefined : { name, value: v };
        },
    }),
    headers: async () => current?.headers ?? new Headers(),
};

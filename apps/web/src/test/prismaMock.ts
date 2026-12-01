import { vi, type Mock } from "vitest";

// A stand-in for the Prisma client: `prismaMock.<model>.<method>` is a vi.fn created on
// first use, so a test only stubs the calls it cares about. Unstubbed calls return a
// harmless empty value of the right shape (findMany → [], count → 0, updateMany → {count: 0},
// everything else → null). $transaction runs an interactive callback against the same mock,
// or awaits an array of operations.
//
// Usage in a test file:
//   vi.mock("@/lib/prisma", async () => ({ default: (await import("@/test/prismaMock")).prismaMock }));
//   import { prismaMock, resetPrismaMock } from "@/test/prismaMock";

type ModelMock = Record<string, Mock>;

function defaultFor(method: string): unknown {
    if (method === "findMany" || method === "groupBy") return [];
    if (method === "count") return 0;
    if (method === "updateMany" || method === "deleteMany" || method === "createMany") return { count: 0 };
    return null;
}

const models = new Map<string, ModelMock>();

function model(name: string): ModelMock {
    let m = models.get(name);
    if (!m) {
        m = new Proxy({} as ModelMock, {
            get(target, method: string) {
                if (!(method in target)) target[method] = vi.fn(async () => defaultFor(method));
                return target[method];
            },
        });
        models.set(name, m);
    }
    return m;
}

const transaction = vi.fn(async (arg: unknown) =>
    typeof arg === "function" ? (arg as (tx: unknown) => unknown)(prismaMock) : Promise.all(arg as unknown[])
);

export const prismaMock: any = new Proxy(
    {},
    {
        get(_t, key: string) {
            if (key === "$transaction") return transaction;
            if (key === "then") return undefined; // not a thenable
            if (key.startsWith("$")) return vi.fn();
            return model(key);
        },
    }
);

export function resetPrismaMock() {
    models.clear();
    transaction.mockClear();
}

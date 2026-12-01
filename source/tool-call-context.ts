import { randomUuidV4 } from './utils/compat-uuid';

export type McpToolCallLifecycleState = 'running' | 'completing' | 'completed';

export interface McpToolCallContext {
    readonly operationId: string;
    readonly lifecycleState: McpToolCallLifecycleState;
    getHeader(name: string): string | undefined;
}

export type McpRequestHeaders = Readonly<Record<string, string | readonly string[] | undefined>>;

type ToolCallFinalizer = () => void | Promise<void>;

interface MutableMcpToolCallContext {
    publicContext: Readonly<McpToolCallContext>;
    lifecycleState: McpToolCallLifecycleState;
    readonly finalizers: Map<string | symbol, ToolCallFinalizer>;
    completionPromise?: Promise<void>;
}

interface ContextStorageLike<T> {
    getStore(): T | undefined;
    run<R>(store: T, callback: () => R): R;
}

function createContextStorage(): ContextStorageLike<MutableMcpToolCallContext> {
    try {
        const asyncHooks = require('async_hooks');
        if (asyncHooks && typeof asyncHooks.AsyncLocalStorage === 'function') {
            return new asyncHooks.AsyncLocalStorage();
        }
    } catch {}
    // Fallback stack for Node < 12.17 builds without AsyncLocalStorage
    let currentStore: MutableMcpToolCallContext | undefined;
    return {
        getStore(): MutableMcpToolCallContext | undefined {
            return currentStore;
        },
        run<R>(store: MutableMcpToolCallContext, callback: () => R): R {
            const prev = currentStore;
            currentStore = store;
            try {
                return callback();
            } finally {
                currentStore = prev;
            }
        }
    };
}

const toolCallContextStorage = createContextStorage();

export function getCurrentToolCallContext(): Readonly<McpToolCallContext> | undefined {
    const store = toolCallContextStorage.getStore();
    return store ? store.publicContext : undefined;
}

export function requireMcpToolCallContext(): Readonly<McpToolCallContext> {
    const context = getCurrentToolCallContext();
    if (!context) {
        throw new Error('MCP tool-call context is unavailable outside a tool handler');
    }
    return context;
}

export function runWithMcpToolCallContext<T>(
    headers: McpRequestHeaders | undefined,
    callback: () => T
): T {
    const headerSnapshot = snapshotHeaders(headers);
    const mutableContext = {
        lifecycleState: 'running' as McpToolCallLifecycleState,
        finalizers: new Map<string | symbol, ToolCallFinalizer>()
    } as MutableMcpToolCallContext;
    const publicContext: Readonly<McpToolCallContext> = Object.freeze({
        operationId: randomUuidV4(),
        get lifecycleState() {
            return mutableContext.lifecycleState;
        },
        getHeader(name: string): string | undefined {
            return headerSnapshot.get(name.toLowerCase());
        }
    });
    mutableContext.publicContext = publicContext;

    return toolCallContextStorage.run(mutableContext, callback);
}

export function registerToolCallFinalizer(
    key: string | symbol,
    callback: () => void | Promise<void>
): void {
    const context = requireMutableContext();
    if (context.lifecycleState !== 'running') {
        throw new Error(`MCP tool-call context is ${context.lifecycleState}`);
    }
    if (typeof key !== 'string' && typeof key !== 'symbol') {
        throw new TypeError('MCP tool-call finalizer key must be a string or symbol');
    }
    if (typeof callback !== 'function') {
        throw new TypeError('MCP tool-call finalizer must be a function');
    }
    if (!context.finalizers.has(key)) {
        context.finalizers.set(key, callback);
    }
}

export function completeMcpToolCallContext(): Promise<void> {
    const context = requireMutableContext();
    if (context.completionPromise) {
        return context.completionPromise;
    }
    if (context.lifecycleState === 'completed') {
        return Promise.resolve();
    }

    context.lifecycleState = 'completing';
    const finalizers = Array.from(context.finalizers.values());
    context.finalizers.clear();

    context.completionPromise = Promise.resolve().then(async () => {
        const errors: unknown[] = [];
        try {
            for (const finalizer of finalizers) {
                try {
                    await finalizer();
                } catch (error) {
                    errors.push(error);
                }
            }
            if (errors.length === 1) {
                throw errors[0];
            }
            if (errors.length > 1) {
                throw new Error(`Multiple MCP tool-call finalizers failed: ${errors.map(String).join('; ')}`);
            }
        } finally {
            context.lifecycleState = 'completed';
        }
    });

    return context.completionPromise;
}

function requireMutableContext(): MutableMcpToolCallContext {
    const context = toolCallContextStorage.getStore();
    if (!context) {
        throw new Error('MCP tool-call context is unavailable outside a tool handler');
    }
    return context;
}

function snapshotHeaders(headers: McpRequestHeaders | undefined): ReadonlyMap<string, string> {
    const snapshot = new Map<string, string>();
    if (!headers) {
        return snapshot;
    }
    for (const [name, value] of Object.entries(headers)) {
        const normalizedName = name.toLowerCase();
        if (snapshot.has(normalizedName)) {
            continue;
        }
        const firstValue = typeof value === 'string' ? value : (Array.isArray(value) ? value[0] : undefined);
        if (firstValue !== undefined) {
            snapshot.set(normalizedName, firstValue);
        }
    }
    return snapshot;
}

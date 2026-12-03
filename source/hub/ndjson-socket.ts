import * as net from 'net';

const DEFAULT_MAX_LINE_BYTES = 64 * 1024 * 1024; // 64 MB (supports large base64 screenshots)

/**
 * Zero-dependency NDJSON (newline-delimited JSON) framing wrapper over net.Socket.
 * Compatible with Node 12+ so it ports directly to Creator 2.4.x without changes.
 */
export class NdjsonConnection<TIn = any, TOut = any> {
    private socket: net.Socket;
    /** Pieces of the frame currently being received (joined once, when its newline arrives). */
    private pendingParts: string[] = [];
    /** UTF-8 size of `pendingParts`, maintained incrementally. */
    private pendingBytes: number = 0;
    private closed: boolean = false;
    private closeNotified: boolean = false;
    private maxLineBytes: number;
    private messageHandlers: Array<(msg: TIn) => void> = [];
    private closeHandlers: Array<(hadError: boolean) => void> = [];
    private errorHandlers: Array<(err: Error) => void> = [];

    constructor(socket: net.Socket, maxLineBytes: number = DEFAULT_MAX_LINE_BYTES) {
        this.socket = socket;
        this.maxLineBytes = maxLineBytes;
        this.socket.setEncoding('utf8');

        this.socket.on('data', (chunk: string) => {
            this.handleChunk(chunk);
        });

        this.socket.on('close', (hadError: boolean) => {
            this.notifyClosed(hadError);
        });

        this.socket.on('error', (err: Error) => {
            this.emitError(err);
        });
    }

    private emitError(err: Error): void {
        for (const handler of this.errorHandlers) {
            try { handler(err); } catch {}
        }
    }

    private notifyClosed(hadError: boolean): void {
        if (this.closeNotified) return;
        this.closeNotified = true;
        this.closed = true;
        this.resetPending();
        for (const handler of this.closeHandlers) {
            try { handler(hadError); } catch {}
        }
    }

    private resetPending(): void {
        this.pendingParts = [];
        this.pendingBytes = 0;
    }

    /**
     * Split incoming text into newline-delimited frames.
     * Linear in the bytes received: only the new chunk is scanned for '\n' and measured, so a
     * multi-MB frame arriving in thousands of chunks is never re-scanned or re-measured as a whole.
     */
    private handleChunk(chunk: string): void {
        let start = 0;
        while (start < chunk.length) {
            // A message handler may have closed the connection: drop the rest of the chunk
            if (this.closeNotified) return;

            const newlineIdx = chunk.indexOf('\n', start);
            const end = newlineIdx === -1 ? chunk.length : newlineIdx;
            const piece = start === 0 && end === chunk.length ? chunk : chunk.slice(start, end);

            this.pendingBytes += Buffer.byteLength(piece, 'utf8');
            if (this.pendingBytes > this.maxLineBytes) {
                const err = new Error(`NDJSON frame exceeded max limit (${this.maxLineBytes} bytes)`);
                this.resetPending();
                this.emitError(err);
                this.destroy();
                return;
            }

            if (newlineIdx === -1) {
                // Frame still incomplete: keep the piece until its newline arrives
                this.pendingParts.push(piece);
                return;
            }

            let rawLine = piece;
            if (this.pendingParts.length > 0) {
                this.pendingParts.push(piece);
                rawLine = this.pendingParts.join('');
            }
            this.resetPending();
            start = newlineIdx + 1;

            this.dispatchLine(rawLine.trim());
        }
    }

    private dispatchLine(rawLine: string): void {
        if (!rawLine) return;
        try {
            const parsed = JSON.parse(rawLine) as TIn;
            for (const handler of this.messageHandlers) {
                try { handler(parsed); } catch {}
            }
        } catch (parseErr: any) {
            this.emitError(new Error(`Invalid NDJSON payload: ${parseErr?.message || parseErr}`));
        }
    }

    /**
     * Queue an NDJSON frame onto the socket.
     * Note: socket.write() returns false on normal Node.js backpressure (>= 16 KiB)
     * even though the payload IS buffered and delivered; therefore we return true once
     * accepted by write() and surface actual write failures via error callback/event.
     */
    public send(message: TOut): boolean {
        if (this.closed || this.socket.destroyed || !this.socket.writable) {
            return false;
        }
        try {
            const payload = JSON.stringify(message) + '\n';
            this.socket.write(payload, 'utf8', (writeErr?: Error | null) => {
                if (writeErr) {
                    this.emitError(writeErr);
                }
            });
            return true;
        } catch (err: any) {
            this.emitError(err instanceof Error ? err : new Error(String(err)));
            return false;
        }
    }

    public onMessage(handler: (msg: TIn) => void): void {
        this.messageHandlers.push(handler);
    }

    public onClose(handler: (hadError: boolean) => void): void {
        this.closeHandlers.push(handler);
        if (this.closeNotified) {
            try { handler(false); } catch {}
        }
    }

    public onError(handler: (err: Error) => void): void {
        this.errorHandlers.push(handler);
    }

    public isClosed(): boolean {
        return this.closed || this.socket.destroyed;
    }

    public close(): void {
        if (this.closed) return;
        try {
            this.socket.end();
        } catch {}
    }

    public destroy(): void {
        if (this.closeNotified && this.socket.destroyed) return;
        try {
            this.socket.destroy();
        } catch {}
        // Ensure close handlers always fire even if socket was already destroyed or never emitted 'close'
        this.notifyClosed(false);
    }
}

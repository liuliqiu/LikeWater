/**
 * ACP JSON-RPC framing (newline-delimited JSON + optional LSP Content-Length).
 * Shared by the ACP server (packages/cli) and ACP client/target (packages/agents).
 */
export class JsonRpcFrameParser {
  private buffer: Buffer = Buffer.alloc(0);

  push(chunk: Buffer | string): string[] {
    const incoming = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    if (incoming.length === 0) return [];
    this.buffer =
      this.buffer.length === 0 ? Buffer.from(incoming) : Buffer.concat([this.buffer, incoming]);
    return this.drain(false);
  }

  end(): string[] {
    return this.drain(true);
  }

  private drain(final: boolean): string[] {
    const out: string[] = [];
    const headerPrefix = "content-length:";
    while (this.buffer.length > 0) {
      // Ignore inter-frame whitespace/newlines.
      let leading = 0;
      while (leading < this.buffer.length) {
        const byte = this.buffer[leading];
        if (byte === 0x0a || byte === 0x0d || byte === 0x20 || byte === 0x09) leading += 1;
        else break;
      }
      if (leading > 0) this.buffer = this.buffer.subarray(leading);
      if (this.buffer.length === 0) break;

      const headText = this.buffer.subarray(0, Math.min(this.buffer.length, 64)).toString("utf8");
      const lowerHead = headText.toLowerCase();
      if (headerPrefix.startsWith(lowerHead) && lowerHead.length < headerPrefix.length) {
        if (!final) break;
        const rest = this.buffer.toString("utf8").trim();
        this.buffer = Buffer.alloc(0);
        if (rest) out.push(rest);
        break;
      }
      if (lowerHead.startsWith(headerPrefix)) {
        const crlfIndex = this.buffer.indexOf("\r\n\r\n");
        const lfIndex = this.buffer.indexOf("\n\n");
        let bodyStart = -1;
        let headerEnd = -1;
        if (crlfIndex >= 0 && (lfIndex < 0 || crlfIndex <= lfIndex)) {
          headerEnd = crlfIndex;
          bodyStart = crlfIndex + 4;
        } else if (lfIndex >= 0) {
          headerEnd = lfIndex;
          bodyStart = lfIndex + 2;
        }
        if (bodyStart < 0) {
          if (final) {
            const rest = this.buffer.toString("utf8").trim();
            this.buffer = Buffer.alloc(0);
            if (rest) out.push(rest);
          }
          break;
        }
        const headerText = this.buffer.subarray(0, headerEnd).toString("utf8");
        const match = /content-length:\s*(\d+)/i.exec(headerText);
        if (!match) {
          // Malformed header: skip it and continue scanning.
          this.buffer = this.buffer.subarray(bodyStart);
          continue;
        }
        const length = Number(match[1]);
        if (this.buffer.length < bodyStart + length) {
          if (final) this.buffer = Buffer.alloc(0);
          break;
        }
        const body = this.buffer
          .subarray(bodyStart, bodyStart + length)
          .toString("utf8")
          .trim();
        this.buffer = this.buffer.subarray(bodyStart + length);
        if (body.length > 0) out.push(body);
        continue;
      }

      const newlineIndex = this.buffer.indexOf(0x0a);
      if (newlineIndex < 0) {
        if (final) {
          const rest = this.buffer.toString("utf8").trim();
          this.buffer = Buffer.alloc(0);
          if (rest) out.push(rest);
        }
        break;
      }
      const line = this.buffer.subarray(0, newlineIndex).toString("utf8").replace(/\r$/, "").trim();
      this.buffer = this.buffer.subarray(newlineIndex + 1);
      if (line.length > 0) out.push(line);
    }
    return out;
  }
}

/** Convenience helper: parse all complete frames from a complete input blob. */
export function parseAcpFrames(input: string | Buffer): string[] {
  const parser = new JsonRpcFrameParser();
  return [...parser.push(input), ...parser.end()];
}

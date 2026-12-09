#!/usr/bin/env node
import { isJSONRPCRequest, PROTOCOL_VERSION_META_KEY, UnsupportedProtocolVersionError } from "@modelcontextprotocol/server";
import { serveStdio, StdioServerTransport } from "@modelcontextprotocol/server/stdio";

import { createServer, PROTOCOL_VERSION } from "./server.js";

class VersionCheckedStdioTransport extends StdioServerTransport {
  public override async start(): Promise<void> {
    const onmessage = this.onmessage;
    // SDK 2.5 checks the opening version, but lets later requests reuse its pinned codec with another version.
    this.onmessage = message => {
      if (isJSONRPCRequest(message)) {
        const version = message.params?._meta?.[PROTOCOL_VERSION_META_KEY];
        if (typeof version === "string" && version !== PROTOCOL_VERSION) {
          const error = new UnsupportedProtocolVersionError({ requested: version, supported: [PROTOCOL_VERSION] });
          void this.send({ jsonrpc: "2.0", id: message.id, error: { code: error.code, message: error.message, data: error.data } })
            .catch(error => process.stderr.write(`[source-rag] ${error instanceof Error ? error.message : String(error)}\n`));
          return;
        }
      }
      onmessage?.(message);
    };
    await super.start();
  }
}

serveStdio(createServer, {
  legacy: "reject",
  transport: new VersionCheckedStdioTransport(),
  onerror: error => process.stderr.write(`[source-rag] ${error.message}\n`)
});

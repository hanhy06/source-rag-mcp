import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import type { IncomingMessage } from "node:http";
import https from "node:https";
import { pipeline } from "node:stream/promises";

async function getResponse(url: string, redirects = 0): Promise<IncomingMessage> {
  return await new Promise((resolve, reject) => {
    const request = https.get(url, response => {
      if (response.statusCode && response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
        response.resume();
        if (redirects >= 5) {
          reject(new Error(`Too many redirects while fetching: ${url}`));
          return;
        }
        void getResponse(new URL(response.headers.location, url).toString(), redirects + 1).then(resolve, reject);
      } else if (response.statusCode !== 200) {
        response.resume();
        reject(new Error(`Request failed: ${response.statusCode} ${response.statusMessage}`));
      } else {
        resolve(response);
      }
    });
    request.on("error", reject);
  });
}

export async function fetchJson<T>(url: string): Promise<T> {
  const response = await getResponse(url);
  const chunks: Buffer[] = [];
  for await (const chunk of response) chunks.push(Buffer.from(chunk));
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as T;
}

export async function downloadFile(url: string, outputPath: string): Promise<void> {
  const response = await getResponse(url);
  await pipeline(response, createWriteStream(outputPath));
}

export async function hashFile(filePath: string, algorithm: "sha1" | "sha256"): Promise<string> {
  const hash = createHash(algorithm);
  for await (const chunk of createReadStream(filePath)) hash.update(chunk);
  return hash.digest("hex");
}

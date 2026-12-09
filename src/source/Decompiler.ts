import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";

import { downloadFile, hashFile } from "./Download.js";

const VINEFLOWER_VERSION = "1.12.0";
const VINEFLOWER_URL = `https://repo.maven.apache.org/maven2/org/vineflower/vineflower/${VINEFLOWER_VERSION}/vineflower-${VINEFLOWER_VERSION}.jar`;
const VINEFLOWER_SHA256 = "1dfcfe974395734fa467ce620661c7623d05ba83670de0529b1fbd63ff548b9d";

export type DecompileResult = {
  input: string;
  outputDir: string;
  decompilerJar: string;
};

export class Decompiler {
  private readonly dataDir: string;

  public constructor(dataDir = process.env.SOURCE_RAG_DATA ?? path.resolve(".source-rag")) {
    this.dataDir = path.resolve(dataDir);
  }

  public async decompile(input: string, outputDir: string): Promise<DecompileResult> {
    const absoluteInput = path.resolve(input);
    const absoluteOutputDir = path.resolve(outputDir);
    await stat(absoluteInput);
    await mkdir(absoluteOutputDir, { recursive: true });

    const decompilerJar = await this.ensureVineflower();
    await this.runJava([
      "-jar",
      decompilerJar,
      absoluteInput,
      absoluteOutputDir
    ]);

    return {
      input: absoluteInput,
      outputDir: absoluteOutputDir,
      decompilerJar
    };
  }

  private async ensureVineflower(): Promise<string> {
    const toolDir = path.join(this.dataDir, "tools");
    const jarPath = path.join(toolDir, `vineflower-${VINEFLOWER_VERSION}.jar`);

    try {
      await stat(jarPath);
      if (await hashFile(jarPath, "sha256") === VINEFLOWER_SHA256) return jarPath;
    } catch {
      // download below
    }
    await mkdir(toolDir, { recursive: true });
    const temporaryPath = `${jarPath}.tmp-${randomUUID()}`;
    try {
      await downloadFile(VINEFLOWER_URL, temporaryPath);
      const actualSha256 = await hashFile(temporaryPath, "sha256");
      if (actualSha256 !== VINEFLOWER_SHA256) throw new Error(`Vineflower SHA-256 mismatch. Expected ${VINEFLOWER_SHA256}, received ${actualSha256}.`);
      await rm(jarPath, { force: true });
      await rename(temporaryPath, jarPath);
      return jarPath;
    } catch (error) {
      await rm(temporaryPath, { force: true });
      throw error;
    }
  }

  private async runJava(args: string[]): Promise<void> {
    return await new Promise((resolve, reject) => {
      const process = spawn("java", args, {
        windowsHide: true
      });

      const stderr: Buffer[] = [];
      process.stdout.resume();
      process.stderr.on("data", chunk => stderr.push(Buffer.from(chunk)));
      process.on("error", reject);
      process.on("close", code => {
        if (code === 0) {
          resolve();
          return;
        }

        reject(new Error(`Vineflower failed with exit code ${code}\n${Buffer.concat(stderr).toString("utf8")}`));
      });
    });
  }
}

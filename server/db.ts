import mongoose from "mongoose";
import { homedir } from "node:os";
import { join } from "node:path";

let memoryServer: { stop(): Promise<boolean> } | null = null;

/** Connects to MONGODB_URI, or to an in-memory MongoDB when none is given (dev and tests). */
export async function connectDB(uri?: string) {
  if (mongoose.connection.readyState === 1) return;
  if (!uri) {
    if (process.env.NODE_ENV === "production") throw new Error("MONGODB_URI is required in production");
    // Short shared cache path: Windows can't start binaries with paths over 260 characters.
    process.env.MONGOMS_DOWNLOAD_DIR ??= join(homedir(), ".cache", "mongodb-binaries");
    const { MongoMemoryServer } = await import("mongodb-memory-server");
    const server = await MongoMemoryServer.create();
    memoryServer = server;
    uri = server.getUri("stocksync");
    console.log("[db] MONGODB_URI not set: using an in-memory database");
  }
  await mongoose.connect(uri);
}

export async function disconnectDB() {
  await mongoose.disconnect();
  await memoryServer?.stop();
  memoryServer = null;
}

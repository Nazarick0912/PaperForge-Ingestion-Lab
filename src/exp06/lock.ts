import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface RunLockMetadata {
  pid: number;
  hostname: string;
  mode: string;
  acquiredAt: string;
}

/**
 * Atomic OS-level exclusive lockfile (O_CREAT | O_EXCL via "wx") preventing
 * simultaneous runner processes from bypassing persistent request/spend limits.
 */
export class ExclusiveRunLock {
  private acquired = false;
  private readonly cleanupHandler: () => void;

  constructor(public readonly lockPath: string) {
    this.cleanupHandler = () => {
      this.release();
    };
  }

  public acquire(mode: string): RunLockMetadata {
    if (this.acquired) {
      throw new Error(`Lock already held by this process at ${this.lockPath}`);
    }
    fs.mkdirSync(path.dirname(this.lockPath), { recursive: true });
    const meta: RunLockMetadata = {
      pid: process.pid,
      hostname: os.hostname(),
      mode,
      acquiredAt: new Date().toISOString(),
    };
    let fd: number | null = null;
    try {
      fd = fs.openSync(this.lockPath, "wx");
      fs.writeFileSync(fd, JSON.stringify(meta, null, 2), "utf8");
      this.acquired = true;
      process.once("exit", this.cleanupHandler);
      process.once("SIGINT", this.cleanupHandler);
      process.once("SIGTERM", this.cleanupHandler);
      return meta;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "EEXIST") {
        let holder = "unknown holder";
        try {
          holder = fs.readFileSync(this.lockPath, "utf8").trim();
        } catch {
          // Ignore secondary read failure
        }
        throw new Error(
          `Exclusive run lock already exists at ${this.lockPath} (${holder}). ` +
            `Refusing simultaneous execution to protect cumulative request and RM5 spend limits.`
        );
      }
      throw err;
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // Ignore close error
        }
      }
    }
  }

  public release(): void {
    if (!this.acquired) return;
    this.acquired = false;
    process.removeListener("exit", this.cleanupHandler);
    process.removeListener("SIGINT", this.cleanupHandler);
    process.removeListener("SIGTERM", this.cleanupHandler);
    try {
      if (fs.existsSync(this.lockPath)) {
        fs.unlinkSync(this.lockPath);
      }
    } catch {
      // Ignore unlink error during shutdown
    }
  }
}

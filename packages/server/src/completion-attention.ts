import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";

type Completion = { identity: string; activityAt: string; seen: boolean; acknowledgedAt?: string };
const retentionMs = 7 * 24 * 60 * 60_000;

/** IDs and completion dates only; no transcript, title, or navigation recency. */
export class CompletionAttention {
  private readonly entries = new Map<string, Completion>();
  private fingerprint = "";

  constructor(private readonly file: string | undefined, private readonly now: () => Date) {
    if (!file) return;
    try {
      const stat = lstatSync(file);
      if (!stat.isFile()) return;
      const value = JSON.parse(readFileSync(file, "utf8"));
      if (value?.version !== 1 || !Array.isArray(value.entries)) return;
      for (const [key, entry] of value.entries) {
        if (typeof key !== "string" || key.length > 1_024
          || typeof entry?.identity !== "string" || entry.identity.length > 1_024
          || typeof entry.seen !== "boolean" || typeof entry.activityAt !== "string"
          || (entry.acknowledgedAt !== undefined && typeof entry.acknowledgedAt !== "string")) continue;
        const age = this.now().valueOf() - Date.parse(entry.activityAt);
        const seenAge = entry.seen
          ? this.now().valueOf() - Date.parse(entry.acknowledgedAt ?? entry.activityAt)
          : 0;
        if (Number.isFinite(age) && age >= 0
          && (!entry.seen || (Number.isFinite(seenAge) && seenAge >= 0 && seenAge <= retentionMs))) {
          this.entries.set(key, entry);
        }
      }
      this.fingerprint = this.serialize();
    } catch { /* Missing or invalid state never marks a completion seen. */ }
  }

  get(key: string, identity: string): Completion | undefined {
    const entry = this.entries.get(key);
    if (entry?.identity !== identity) return undefined;
    if (!entry.seen) return entry;
    const seenAt = Date.parse(entry.acknowledgedAt ?? entry.activityAt);
    return Number.isFinite(seenAt) && seenAt >= this.now().valueOf() - retentionMs ? entry : undefined;
  }

  latest(key: string): Completion | undefined {
    const entry = this.entries.get(key);
    return entry ? this.get(key, entry.identity) : undefined;
  }

  observe(key: string, identity: string, activityAt: string): void {
    if (!this.get(key, identity)) this.entries.set(key, { identity, activityAt, seen: false });
  }

  acknowledge(key: string, identity: string, activityAt: string): void {
    this.entries.set(key, {
      identity,
      activityAt,
      seen: true,
      acknowledgedAt: this.now().toISOString(),
    });
  }

  forget(key: string): void { this.entries.delete(key); }

  save(): void {
    const cutoff = this.now().valueOf() - retentionMs;
    for (const [key, entry] of this.entries) {
      const seenAt = Date.parse(entry.acknowledgedAt ?? entry.activityAt);
      if (entry.seen && (!Number.isFinite(seenAt) || seenAt < cutoff)) this.entries.delete(key);
    }
    // One latest completion per conversation. Rendering limits must not evict
    // unreviewed results (or fresh acknowledgments that would then rearm).
    const value = this.serialize();
    if (!this.file || value === this.fingerprint) return;
    const draft = `${this.file}.${randomUUID()}.tmp`;
    try {
      mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      try { if (!lstatSync(this.file).isFile()) throw new Error("Invalid attention file"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      writeFileSync(draft, value, { mode: 0o600, flag: "wx" });
      renameSync(draft, this.file);
      this.fingerprint = value;
    } catch { console.warn("Agent Visor could not save completion attention state."); }
    finally { rmSync(draft, { force: true }); }
  }

  private serialize(): string { return JSON.stringify({ version: 1, entries: [...this.entries] }); }
}

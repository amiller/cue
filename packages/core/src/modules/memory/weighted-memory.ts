import { JsonObject, JsonValue, newId, now as currentTime } from "../../shared/types/cue-protocol.types.js";

export interface MemoryRecord<T = JsonValue> {
  id: string;
  lane: string;
  value: T;
  timestamp: number;
  weight: number;
  ttlSeconds?: number;
  sticky?: boolean;
  metadata?: JsonObject;
}

export interface WeightedMemoryEntry<T = JsonValue> extends MemoryRecord<T> {
  ageSeconds: number;
  position: number;
  effectiveWeight: number;
  normalizedWeight?: number;
}

export interface WeightedMemoryOptions {
  lane?: string;
  maxItems?: number;
  defaultWeight?: number;
  positionDecay?: number;
  minWeight?: number;
  halfLifeSeconds?: number;
}

export interface WeightedMemoryReadOptions {
  now?: number;
  maxItems?: number;
  minWeight?: number;
  normalize?: boolean;
}

export class WeightedMemory<T = JsonValue> {
  readonly lane: string;
  readonly maxItems: number;
  readonly defaultWeight: number;
  readonly positionDecay: number;
  readonly minWeight: number;
  readonly halfLifeSeconds?: number;

  private records: MemoryRecord<T>[] = [];

  constructor(options: WeightedMemoryOptions = {}) {
    this.lane = options.lane ?? "memory";
    this.maxItems = options.maxItems ?? 20;
    this.defaultWeight = options.defaultWeight ?? 1;
    this.positionDecay = options.positionDecay ?? 0.5;
    this.minWeight = options.minWeight ?? 0.05;
    this.halfLifeSeconds = options.halfLifeSeconds;
  }

  remember(
    value: T,
    options: {
      id?: string;
      lane?: string;
      timestamp?: number;
      weight?: number;
      ttlSeconds?: number;
      sticky?: boolean;
      metadata?: JsonObject;
    } = {}
  ): MemoryRecord<T> {
    const record: MemoryRecord<T> = {
      id: options.id ?? newId(),
      lane: options.lane ?? this.lane,
      value,
      timestamp: options.timestamp ?? currentTime(),
      weight: options.weight ?? this.defaultWeight,
      ttlSeconds: options.ttlSeconds,
      sticky: options.sticky,
      metadata: options.metadata
    };
    this.records.push(record);
    this.prune(record.timestamp);
    return record;
  }

  all(options: { now?: number } = {}): MemoryRecord<T>[] {
    this.prune(options.now ?? currentTime());
    return [...this.records].sort((a, b) => b.timestamp - a.timestamp);
  }

  active(options: WeightedMemoryReadOptions = {}): WeightedMemoryEntry<T>[] {
    const referenceNow = options.now ?? currentTime();
    this.prune(referenceNow);

    const minWeight = options.minWeight ?? this.minWeight;
    const maxItems = options.maxItems ?? this.maxItems;
    let recencyPosition = 0;

    let entries = [...this.records]
      .sort((a, b) => b.timestamp - a.timestamp)
      .map((record): WeightedMemoryEntry<T> => {
        const ageSeconds = Math.max(0, referenceNow - record.timestamp);
        const position = record.sticky ? 0 : recencyPosition++;
        let effectiveWeight = record.weight;

        if (!record.sticky) {
          effectiveWeight *= Math.pow(this.positionDecay, position);
          if (this.halfLifeSeconds && this.halfLifeSeconds > 0) {
            effectiveWeight *= Math.pow(0.5, ageSeconds / this.halfLifeSeconds);
          }
        }

        return {
          ...record,
          ageSeconds,
          position,
          effectiveWeight
        };
      })
      .filter((entry) => entry.sticky || entry.effectiveWeight >= minWeight)
      .slice(0, maxItems);

    if (options.normalize) {
      const total = entries.reduce((sum, entry) => sum + entry.effectiveWeight, 0);
      if (total > 0) {
        entries = entries.map((entry) => ({
          ...entry,
          normalizedWeight: entry.effectiveWeight / total
        }));
      }
    }

    return entries;
  }

  weightedTuples(
    renderValue: (entry: WeightedMemoryEntry<T>) => string = (entry) =>
      typeof entry.value === "string" ? entry.value : JSON.stringify(entry.value),
    options: WeightedMemoryReadOptions = {}
  ): Array<[string, number]> {
    return this.active(options).map((entry) => [
      renderValue(entry),
      entry.normalizedWeight ?? entry.effectiveWeight
    ]);
  }

  render(
    renderEntry: (entry: WeightedMemoryEntry<T>) => string = (entry) => {
      const weight = entry.normalizedWeight ?? entry.effectiveWeight;
      const value = typeof entry.value === "string" ? entry.value : JSON.stringify(entry.value);
      return `[${weight.toFixed(2)}] ${value}`;
    },
    options: WeightedMemoryReadOptions = {}
  ): string {
    return this.active(options)
      .map(renderEntry)
      .filter((line) => line.trim().length > 0)
      .join("\n");
  }

  clear(): void {
    this.records = [];
  }

  prune(referenceNow = currentTime()): void {
    this.records = this.records.filter((record) => {
      if (record.ttlSeconds === undefined) return true;
      return referenceNow - record.timestamp <= record.ttlSeconds;
    });

    while (this.records.length > this.maxItems) {
      const oldestNonStickyIndex = this.findOldestIndex(false);
      const indexToRemove =
        oldestNonStickyIndex >= 0 ? oldestNonStickyIndex : this.findOldestIndex(true);
      if (indexToRemove < 0) return;
      this.records.splice(indexToRemove, 1);
    }
  }

  private findOldestIndex(includeSticky: boolean): number {
    let index = -1;
    let oldestTimestamp = Infinity;
    for (let i = 0; i < this.records.length; i += 1) {
      const record = this.records[i];
      if (!record) continue;
      if (!includeSticky && record.sticky) continue;
      if (record.timestamp < oldestTimestamp) {
        oldestTimestamp = record.timestamp;
        index = i;
      }
    }
    return index;
  }
}

export type MemoryMap = Record<string, WeightedMemory<unknown>>;

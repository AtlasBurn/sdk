export type ImportSource = "helicone" | "portkey" | "langfuse" | "litellm" | "generic";
export declare const IMPORT_SOURCES: ImportSource[];
export interface ImportEvent {
    backfill: true;
    eventId?: string;
    timestamp: string;
    model: string;
    featureId: string;
    runId?: string;
    tags?: Record<string, string>;
    reportedCostUsd?: number;
    usage: {
        prompt_tokens: number;
        completion_tokens: number;
        cache_read_input_tokens?: number;
        cache_creation_input_tokens?: number;
    };
}
export interface ImportOptions {
    /** Property / metadata key whose value becomes the AtlasBurn feature. */
    featureFrom?: string;
    /** "source": keep the old tool's cost. "atlasburn": price from tokens. */
    cost?: "source" | "atlasburn";
}
export type SkipReason = "no-timestamp" | "no-model" | "no-usage" | "not-a-model-call";
export type MappedRow = {
    event: ImportEvent;
    droppedPersonal: number;
} | {
    skip: SkipReason;
};
type Row = Record<string, unknown>;
/** Any common export timestamp → ISO UTC. Times without a zone are UTC in all four tools' exports. */
export declare function toIso(v: unknown): string | undefined;
export declare function detectSource(row: Row): ImportSource | undefined;
export declare function mapRow(source: ImportSource, row: Row, opts?: ImportOptions): MappedRow;
export declare function parseCsv(chunks: AsyncIterable<string> | Iterable<string>): AsyncGenerator<Row>;
/** Rows of a CSV, JSONL or JSON file (a JSON array, or an API page: { data: [...] }). */
export declare function readRows(file: string): AsyncGenerator<Row>;
export {};

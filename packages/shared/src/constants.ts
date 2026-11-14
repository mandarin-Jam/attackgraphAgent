/** Event envelope version written to `events.jsonl` (DESIGN §6.1). */
export const EVENT_SCHEMA_VERSION = 1 as const;

/** Task config file schema version (IMPLEMENTATION §2.5). */
export const TASK_CONFIG_VERSION = 1 as const;

/** Chain names: `[A-Za-z0-9][A-Za-z0-9_.-]{0,63}` (DESIGN §4.2). */
export const CHAIN_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

/** Node ids must not contain whitespace or `/` so `chain/node` refs stay parseable. */
export const NODE_ID_PATTERN = /^[^\s/]{1,128}$/;

/** Rule/milestone kind charset (DESIGN §9.3). */
export const SIGNIFICANCE_KIND_PATTERN = /^[a-z0-9_-]{1,40}$/;

/** Maximum refs per communication node (DESIGN §4.3). */
export const MAX_REFS = 8;

/** Maximum lines per node and maximum characters per line (DESIGN C7). */
export const MAX_LINES = 200;
export const MAX_LINE_LENGTH = 2000;

/** Titles are capped to keep the event log and rendering bounded. */
export const MAX_TITLE_LENGTH = 2000;

/** Text scanned by significance rules is truncated to 4 KB (DESIGN §9.8). */
export const MAX_MATCH_INPUT_LENGTH = 4096;

/** Significance rule file limits (DESIGN §9.7). */
export const MAX_RULES = 50;
export const MAX_RULES_FILE_BYTES = 64 * 1024;
export const MAX_RULE_MATCH_LENGTH = 512;
export const MAX_RULE_TITLE_LENGTH = 200;
export const MAX_RULE_DESCRIPTION_LENGTH = 500;

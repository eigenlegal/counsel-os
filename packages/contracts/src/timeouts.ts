// This module has no imports, so that the web bundle can use it without the schemas.

/** Longest time for one semantic extraction. Large local models can be slow. */
export const SEMANTIC_EXTRACTION_TIMEOUT_MS = 10 * 60_000;

/** `process.run` answers after the run stops, so a client must wait longer than one extraction. */
export const PROCESS_RUN_RPC_TIMEOUT_MS = SEMANTIC_EXTRACTION_TIMEOUT_MS + 5 * 60_000;

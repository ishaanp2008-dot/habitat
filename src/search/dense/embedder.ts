/**
 * Turns texts into vectors for dense search. `id` names the model and its settings; vectors are
 * only comparable when they come from embedders with the same `id`. `embed` resolves to one
 * vector of exactly `dim` floats per input text, in input order, and gives the same vector for the
 * same text whatever else is in the batch.
 */
export interface Embedder {
  readonly id: string;
  readonly dim: number;
  embed(texts: readonly string[]): Promise<Float32Array[]>;
}

/**
 * Why an embedder could not be made. `runtime_unavailable`: the optional model runtime is not
 * installed. `model_missing`: a required model file is absent. `model_failed`: the runtime could
 * not load or run the model files.
 */
export type EmbedderErrorCode = 'runtime_unavailable' | 'model_missing' | 'model_failed';

/** A failed embedder load, with a one-line reason fit for a status page. */
export interface EmbedderError {
  readonly code: EmbedderErrorCode;
  readonly detail: string;
}

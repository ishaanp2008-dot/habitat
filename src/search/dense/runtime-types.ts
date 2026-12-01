// Type shim for the optional @huggingface/transformers runtime: the few members local.ts uses, so
// type checking needs neither the package nor its types. local.ts checks the shape at run time.

/** The output tensor of a feature-extraction call: `dims` is `[texts, dimension]`. */
export interface EmbeddingTensor {
  readonly dims: readonly number[];
  readonly data: Float32Array;
}

/** A loaded feature-extraction pipeline. */
export type FeatureExtractor = (
  texts: string[],
  options: { readonly pooling: 'cls'; readonly normalize: true },
) => Promise<EmbeddingTensor>;

/** The runtime module: its global settings and the pipeline factory. */
export interface TransformersRuntime {
  readonly env: { allowRemoteModels: boolean; allowLocalModels: boolean; localModelPath: string };
  pipeline(
    task: 'feature-extraction',
    model: string,
    options: { readonly dtype: 'fp32'; readonly device: 'cpu' },
  ): Promise<FeatureExtractor>;
}

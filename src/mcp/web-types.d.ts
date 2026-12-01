// The MCP SDK's type declarations name the fetch type HeadersInit, which TypeScript's DOM library
// declares but @types/node 24 does not, and this project compiles without the DOM library.
declare global {
  /** What a fetch call accepts as headers, as the Fetch standard defines it. */
  type HeadersInit = [string, string][] | Record<string, string | readonly string[]> | Headers;
}

export {};

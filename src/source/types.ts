export type SourceType = "minecraft" | "mod" | "custom";

export type SearchFilter = {
  sourceTypes?: SourceType[];
  pathPrefix?: string;
  owner?: string;
  kinds?: SourceSymbolKind[];
  excludeDeclaration?: boolean;
  contextLines?: number;
};

export type SearchMode = "auto" | "symbol" | "text" | "hybrid";

export type SourceSymbolKind = "class" | "interface" | "enum" | "record" | "annotation" | "method" | "constructor" | "field" | "enum_constant";

export type SearchHit = {
  version: string;
  path: string;
  line?: number;
  endLine?: number;
  owner?: string | null;
  kind?: SourceSymbolKind | SourceChunkKind;
  name?: string;
  signature?: string;
  score?: number;
  previewStartLine?: number;
  previewEndLine?: number;
  preview: string;
};

export type MethodComparison = {
  owner: string;
  method: string;
  from: SearchHit;
  to: SearchHit;
  changed: boolean;
  diff: string;
};

export type SourceChunkKind = "file" | "class" | "method" | "constructor" | "initializer";

export type SourceRange = {
  version: string;
  path: string;
  owner: string | null;
  startLine: number;
  endLine: number;
  text: string;
};

export type ParseErrorFile = {
  version: string;
  path: string;
  parseErrorCount: number;
};

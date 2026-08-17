import type { Analyzer } from "./analyzer.js";
import { referencesAnalyzer } from "./references.js";

export { runAnalyzers, type Analyzer, type AnalyzeResult } from "./analyzer.js";
export { referencesAnalyzer, extractReferences, type ReferenceMatch } from "./references.js";

/** All built-in analyzers, in execution order. Add new analyzers here. */
export const BUILTIN_ANALYZERS: Analyzer[] = [referencesAnalyzer];

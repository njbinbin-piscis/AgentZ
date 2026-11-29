/**
 * TextMate → Monaco tokens provider using vscode-textmate + vscode-oniguruma.
 * Grammars come from {@link languageRegistry}.
 */
import onigWasmUrl from "vscode-oniguruma/release/onig.wasm?url";
import type { GrammarContribution } from "./languageRegistry";
import { languageRegistry } from "./languageRegistry";
import { ideApi } from "../services/tauri/ide";

type TextMateMod = typeof import("vscode-textmate");
type OnigurumaMod = typeof import("vscode-oniguruma");

let textmate: TextMateMod | null = null;
let oniguruma: OnigurumaMod | null = null;
let onigReady = false;
let registry: import("vscode-textmate").Registry | null = null;
const monacoDisposables: { dispose: () => void }[] = [];

/**
 * Map a stack of TextMate scopes (outermost → innermost) onto a standard Monaco
 * token name recognized by built-in Monaco themes (`vs`, `vs-dark`, `hc-black`)
 * as well as VS Code themes imported via `vscodeThemeToMonaco`.
 */
export function mapTextMateScopesToMonacoToken(scopes: readonly string[]): string {
  // Walk innermost → outermost so specific scopes win over enclosing ones.
  for (let i = scopes.length - 1; i >= 0; i--) {
    const s = scopes[i].toLowerCase();
    if (s.startsWith("comment.block.documentation") || s.startsWith("comment.documentation")) return "comment.doc";
    if (s.startsWith("comment")) return "comment";
    if (s.startsWith("string.regexp")) return "regexp";
    if (s.startsWith("string.quoted") || s.startsWith("string.template") || s.startsWith("string")) return "string";
    if (s.startsWith("constant.character.escape")) return "string.escape";
    if (s.startsWith("constant.numeric.hex")) return "number.hex";
    if (s.startsWith("constant.numeric.float")) return "number.float";
    if (s.startsWith("constant.numeric")) return "number";
    if (s.startsWith("constant.language") || s.startsWith("constant.other")) return "constant";
    if (s.startsWith("keyword.operator")) return "operator";
    if (s.startsWith("keyword.control") || s.startsWith("keyword.other") || s.startsWith("keyword")) return "keyword";
    if (s.startsWith("storage.type") || s.startsWith("storage.modifier") || s.startsWith("storage")) return "keyword";
    if (
      s.startsWith("entity.name.type") ||
      s.startsWith("entity.name.class") ||
      s.startsWith("entity.name.struct") ||
      s.startsWith("entity.name.enum") ||
      s.startsWith("entity.name.interface") ||
      s.startsWith("entity.other.inherited-class") ||
      s.startsWith("support.type") ||
      s.startsWith("support.class")
    ) {
      return "type.identifier";
    }
    if (s.startsWith("entity.name.tag")) return "tag";
    if (s.startsWith("entity.other.attribute-name")) return "attribute.name";
    if (s.startsWith("entity.name.function") || s.startsWith("support.function")) return "identifier";
    if (s.startsWith("variable.parameter") || s.startsWith("variable.other") || s.startsWith("variable")) return "variable";
    if (s.startsWith("meta.decorator") || s.startsWith("punctuation.definition.annotation")) return "annotation";
    if (s.startsWith("markup.heading")) return "keyword";
    if (s.startsWith("markup.bold")) return "strong";
    if (s.startsWith("markup.italic")) return "emphasis";
    if (s.startsWith("markup.inline.raw") || s.startsWith("markup.fenced_code")) return "string";
    if (s.startsWith("invalid")) return "invalid";
    if (s.startsWith("punctuation.definition.tag")) return "delimiter";
    if (s.startsWith("punctuation")) return "delimiter";
  }
  return "";
}

async function ensureOnig(): Promise<void> {
  if (onigReady && textmate && oniguruma) return;
  textmate = await import("vscode-textmate");
  oniguruma = await import("vscode-oniguruma");
  const wasmRes = await fetch(onigWasmUrl);
  await oniguruma.loadWASM(await wasmRes.arrayBuffer());
  onigReady = true;
}

function buildRegistry(): import("vscode-textmate").Registry {
  if (!textmate || !oniguruma) throw new Error("textmate engines not loaded");
  const grammarByScope = new Map<string, GrammarContribution>();
  for (const g of languageRegistry.allGrammars()) {
    grammarByScope.set(g.scopeName, g);
  }
  return new textmate.Registry({
    onigLib: Promise.resolve({
      createOnigScanner: (sources: string[]) => oniguruma!.createOnigScanner(sources),
      createOnigString: (s: string) => oniguruma!.createOnigString(s),
    }),
    loadGrammar: async (scopeName: string) => {
      const g = grammarByScope.get(scopeName);
      if (!g || !textmate) return null;
      try {
        const raw = await ideApi.readFile(g.path);
        return textmate.parseRawGrammar(raw.content, g.path);
      } catch {
        return null;
      }
    },
    getInjections: (scopeName: string) => {
      const inject: string[] = [];
      for (const g of languageRegistry.allGrammars()) {
        if (g.injectTo?.includes(scopeName)) inject.push(g.scopeName);
      }
      return inject;
    },
  });
}

/**
 * Register TokensProvider for every contributed grammar that names a language.
 * Returns a dispose function.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function applyTextMateToMonaco(monaco: any): Promise<() => void> {
  const byLang = new Map<string, GrammarContribution>();
  for (const g of languageRegistry.allGrammars()) {
    if (g.language && !byLang.has(g.language)) byLang.set(g.language, g);
  }

  for (const d of monacoDisposables) d.dispose();
  monacoDisposables.length = 0;

  // Avoid loading onig.wasm when no extension contributes a grammar.
  if (byLang.size === 0) return () => undefined;

  await ensureOnig();
  registry = buildRegistry();
  if (!registry || !textmate) return () => undefined;

  for (const [languageId, contrib] of byLang) {
    try {
      const grammar = await registry.loadGrammar(contrib.scopeName);
      if (!grammar) continue;
      const INITIAL = textmate.INITIAL;
      const disposable = monaco.languages.setTokensProvider(languageId, {
        getInitialState: () => INITIAL,
        tokenize: (line: string, state: import("vscode-textmate").StateStack) => {
          const result = grammar.tokenizeLine(line, state);
          return {
            tokens: result.tokens.map((t) => ({
              startIndex: t.startIndex,
              scopes: mapTextMateScopesToMonacoToken(t.scopes),
            })),
            endState: result.ruleStack,
          };
        },
      });
      monacoDisposables.push(disposable);
    } catch {
      // skip broken grammars
    }
  }

  return () => {
    for (const d of monacoDisposables) d.dispose();
    monacoDisposables.length = 0;
  };
}

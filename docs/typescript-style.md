# TypeScript style enforcement

Pupa enforces the [Google TypeScript Style Guide](https://google.github.io/styleguide/tsguide.html) through Biome, GritQL AST plugins, a scanner with a baseline gate, TypeScript compiler options, and git hooks.

## Enforcement layers

Each check runs automatically in `pnpm lint`, git hooks, and the `contract` CI job in `.github/workflows/ci.yml`.

| Layer                     | Config or script                                                                                 | What it enforces                                                                                                                                                                                                                                                                                                                          |
| ------------------------- | ------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Biome core rules          | `biome.json`                                                                                     | 29+ Google TypeScript rules at `error` (`noExplicitAny`, `noVar`, `noDefaultExport`, `noNonNullAssertion`, `useDefaultSwitchClause`, `noNewArray`, `useConsistentMemberAccessibility`, `useReadonlyClassProperties`, `useImportType`, `useExportType`, `useConst`, `noDoubleEquals`, and related rules).                                  |
| Biome GritQL plugins      | `lint/google-ts/*.grit`                                                                          | 11 zero-tolerance AST checks: no `#private` fields, no `import()` type expressions, no `<Type>expr` assertions, no non-literal unary `+`, no `export let`, no exported destructuring, no `parseFloat`, no decimal `parseInt`, no `I`-prefixed interfaces, no `_`-prefixed class members, and no trailing `_` identifiers.                 |
| Strict Biome and AST gate | `lint/biome-google-strict.json`, `lint/google-ts-strict/*.grit`, `scripts/google-style-check.ts` | 4 zero-tolerance comment rules (`ts-nocheck`, `ts-expect-error-in-prod`, `multiline-block-comment`, `jsdoc-type-tag`) plus 7 baseline-gated Biome and GritQL AST rules (`nullable-type-alias`, `array-simple`, `empty-catch`, `multiline-unbraced`, `useConsistentTypeDefinitions`, `useConsistentFunctionStyle`, `useNamingConvention`). |
| TypeScript compiler       | `tsconfig.json`                                                                                  | `strict: true`, `noUncheckedIndexedAccess: true`, `noImplicitOverride: true`, `noFallthroughCasesInSwitch: true`, and `verbatimModuleSyntax: true`.                                                                                                                                                                                       |
| Local git hooks           | `.githooks/pre-commit`, `.githooks/pre-push`                                                     | `pre-commit` runs Biome and `google-style-check.ts --staged` on staged files. Web and desktop setup UI changes also run `check:print` against the Git index. `pre-push` runs `pnpm typecheck` and `pnpm lint`.                                                                                                                            |

## Baseline gate behavior

New files must pass all 18 rules in `scripts/google-style-check.ts` with zero violations. Existing files recorded in `scripts/google-style-baseline.json` cannot increase their count for any baseline rule.

When you fix violations in an existing file, `pnpm lint` reports the stale baseline entry so you can tighten `scripts/google-style-baseline.json` downward.

## Documented toolchain and repo exceptions

Four differences from the Google TypeScript Style Guide are intentional and tracked here.

1. Relative imports keep `.ts` and `.tsx` extensions. `tsconfig.json` enables `allowImportingTsExtensions: true` so Node 24+ runs TypeScript files directly without a build step.
2. Parameter properties and `enum` declarations are disallowed. `tsconfig.json` enables `erasableSyntaxOnly: true` for Node native type stripping.
3. `--isolatedDeclarations` is not enabled. The repository uses `typescript@7.0.2` (`tsgo`), which panics on `--isolatedDeclarations --declaration` and does not ship a JavaScript compiler API.
4. Formatter settings stay at `"indentStyle": "tab"` and `"quoteStyle": "double"` in `biome.json`. Keep those settings until a dedicated formatting commit converts the codebase separately.

Three config files are exempted from `style/noDefaultExport` in `biome.json` because Playwright and Vite load default exports: `playwright.config.ts`, `.claude/skills/verify-pupa/playwright.config.ts`, and `web/vite.config.ts`.

In `lint/biome-google-strict.json`, `useNamingConvention` exempts `objectLiteralProperty` and `typeProperty` so external wire payloads, SQL columns, and HTTP headers can retain their protocol keys without suppression comments.

## Daily commands

Run the full lint gate across the repository:

```sh
pnpm lint
```

Run only the Google TypeScript scanner and baseline check:

```sh
pnpm lint:google
```

Tighten `scripts/google-style-baseline.json` after you fix legacy violations. This command only lowers or removes entries.

```sh
pnpm lint:google:shrink
```

Install local git hooks into `.git/config`. Running `pnpm install` also invokes this script via `prepare`, and skips automatically when `CI` is set.

```sh
pnpm hooks:install
```

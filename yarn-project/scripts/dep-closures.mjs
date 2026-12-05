#!/usr/bin/env node
// Print the transitive TypeScript dependency closure of one or more test (or source) files.
//
// Usage: node scripts/dep-closures.mjs [--all] [--diff-excluded] <path/to/foo.test.ts> [more files...]
//        node scripts/dep-closures.mjs --check
//
// Files are grouped by their containing package's tsconfig and one ts.Program is built per
// group, so sweeping a whole package costs about the same as a single file (a few seconds).
// Each input's individual closure is then recovered with a BFS over the program's per-file
// resolved-import tables.
//
// Closures follow the files a test loads at runtime, not the declarations the compiler
// type-checks against. Module resolution is the compiler's, except that a resolved declaration
// is replaced by the file it declares when that file exists: a cross-package import reaches the
// dependency's dest/*.d.ts through package.json exports and is followed into the .ts it was
// compiled from, and a JSON import that reaches an X.d.json.ts declaration is followed to X.json.
// A declaration imports only what its exported types need, so walking it would miss the modules
// used only inside function bodies, and every contract artifact's .d.json.ts is the same few
// lines whatever the artifact holds. Other packages' sources are resolved with the entry
// package's compiler options, which is only right while all packages share their module
// resolution options.
//
// Dependencies the compiler cannot see (non-literal dynamic imports, worker entry points,
// forked scripts) are declared at the loading site with a structured comment:
//
//   // @dependency <path-or-glob>[, <path-or-glob>...]
//
// Semantics: file-scoped (the containing file additionally depends on the matched files),
// paths relative to the containing file, globs supported. TypeScript targets are walked
// transitively (they join the program as extra roots); other targets (JSON, binaries,
// bundles) are included as closure leaves. `--check` scans all yarn-project sources and
// fails if a non-literal dynamic import, `new Worker(...)`, or child_process `fork(...)`
// site has no @dependency annotation in its file, or if an annotation matches nothing.
// createRequire/require.resolve of npm packages are deliberately not flagged: those resolve
// into version-pinned packages already covered by yarn.lock.
//
// node_modules files are never parsed: the compiler host hands the program an empty stub
// SourceFile for any /node_modules/ path. This is safe because module *resolution* does not go
// through the parser (the resolver reads package.json and probes file existence via the host),
// and because node_modules files cannot pull repo files into a closure — workspace packages are
// reached at their realpaths (yarn symlinks are resolved by the compiler), never via
// /node_modules/. Repo closures are therefore identical to a full parse, while the bulk of a
// program's text (dependency .d.ts trees such as viem's) is skipped. The one visible effect:
// node_modules dependencies appear only as direct-import leaves — their transitive imports are
// not enumerated (for cache purposes they are covered by yarn.lock), so the "node_modules
// files" counts are of direct imports only. JSON files get the same empty stub: they import
// nothing, so no closure loses an edge, and contract artifacts run to megabytes.
//
// By default only repo files are printed; node_modules files are summarized on stderr
// (--all lists them too). With --diff-excluded, every package touched by a closure is shown
// exhaustively as a diff: "+ file" for included, "- file" for that package's source files the
// closure does NOT reach (other packages' *.test.ts files are left out of the "-" side — tests
// never depend on each other's test files). Ambient types injected program-wide by tsconfig
// types/typeRoots are excluded from closures — they are a per-package constant, not per-test
// signal. Runtime reads (fs, spawned binaries, non-literal paths without annotations) remain
// invisible.
//
// Uses two internal-but-stable compiler APIs (SourceFile.imports and
// Program.getResolvedModule, present in TS 5.x); the script fails loudly if either is gone.
import { existsSync, readFileSync, readdirSync } from 'fs';
import path from 'path';
import ts from 'typescript';

const args = process.argv.slice(2);
const all = args.includes('--all');
const diffExcluded = args.includes('--diff-excluded');
const checkMode = args.includes('--check');
const verbose = args.includes('--verbose') || args.includes('-v');
const files = args.filter(a => !a.startsWith('-'));

if (files.length === 0 && !checkMode) {
  console.error(
    'Usage: node scripts/dep-closures.mjs [--all] [--diff-excluded] [--verbose|-v] <file.ts> [more files...]',
  );
  console.error('       node scripts/dep-closures.mjs --check');
  console.error('  --all            also list node_modules dependencies');
  console.error('  --diff-excluded  show touched packages exhaustively: "+ included" / "- not included"');
  console.error('  --check          verify dynamic-load sites carry a // @dependency annotation');
  console.error('  --verbose, -v    print the per-entry summary line (file counts) to stderr');
  process.exit(1);
}

const repoRoot = path.resolve(import.meta.dirname, '../..');

// The file that `file` declares, if it is a declaration and that file exists, or undefined. A package's dest/X.d.ts
// declares the X.ts it was compiled from: dest/ mirrors the package's rootDir, which is either src/ or the package
// directory. X.d.json.ts declares X.json.
const declaredFileCache = new Map();
function fileDeclaredBy(file) {
  if (!declaredFileCache.has(file)) {
    const json = /^(.*)\.d\.json\.ts$/.exec(file);
    const dest = /^(.*)\/dest\/(.*)\.d\.ts$/.exec(file);
    const candidates = json
      ? [`${json[1]}.json`]
      : dest
        ? [`${dest[1]}/src/${dest[2]}.ts`, `${dest[1]}/${dest[2]}.ts`]
        : [];
    declaredFileCache.set(
      file,
      candidates.find(candidate => existsSync(candidate)),
    );
  }
  return declaredFileCache.get(file);
}

// ---------------------------------------------------------------------------
// @dependency annotations
// ---------------------------------------------------------------------------

const ANNOTATION_RE = /^\s*\/\/\s*@dependency\s+(.+)$/gm;

// Expand one annotation spec relative to `dir`. Returns absolute paths; empty = dangling.
function expandDependencySpec(dir, spec) {
  if (/[*?{]/.test(spec)) {
    return ts.sys.readDirectory(dir, undefined, [], [spec]).map(f => path.resolve(f));
  }
  const p = path.resolve(dir, spec);
  return existsSync(p) ? [p] : [];
}

// Absolute targets declared by @dependency comments in `file` (cached). Dangling specs
// warn on stderr in the normal flow; --check turns them into failures.
const annotationCache = new Map();
function annotationTargets(file) {
  if (!annotationCache.has(file)) {
    const out = [];
    if (existsSync(file)) {
      const dir = path.dirname(file);
      for (const m of readFileSync(file, 'utf8').matchAll(ANNOTATION_RE)) {
        for (const spec of m[1]
          .split(',')
          .map(s => s.trim())
          .filter(Boolean)) {
          const matches = expandDependencySpec(dir, spec);
          if (matches.length === 0) {
            console.error(`WARNING: @dependency matches nothing: '${spec}' (in ${path.relative(repoRoot, file)})`);
          }
          out.push(...matches);
        }
      }
    }
    annotationCache.set(file, out);
  }
  return annotationCache.get(file);
}

// ---------------------------------------------------------------------------
// --check: dynamic-load sites must be annotated; annotations must resolve
// ---------------------------------------------------------------------------

// A file can only produce a --check violation if its text contains one of these triggers
// (dynamic import, worker construction, fork, or an annotation to validate). This is a
// conservative superset of what the AST scan detects, and lets ~95% of files skip parsing.
const CHECK_TRIGGER_RE = /import\s*\(|new\s+Worker|\bfork\b|@dependency/;

function runCheck() {
  const srcFiles = ts.sys.readDirectory(
    path.join(repoRoot, 'yarn-project'),
    ['.ts'],
    ['**/node_modules/**', '**/dest/**'],
    ['*/src/**/*.ts'],
  );
  const violations = [];
  for (const f of srcFiles) {
    const text = readFileSync(f, 'utf8');
    if (!CHECK_TRIGGER_RE.test(text)) continue;
    const rel = path.relative(repoRoot, f);
    const hasAnnotation = new RegExp(ANNOTATION_RE.source, 'm').test(text);

    // Dangling annotations rot silently — fail them here.
    if (hasAnnotation) {
      for (const m of text.matchAll(ANNOTATION_RE)) {
        for (const spec of m[1]
          .split(',')
          .map(s => s.trim())
          .filter(Boolean)) {
          if (expandDependencySpec(path.dirname(f), spec).length === 0) {
            violations.push(`${rel}: @dependency matches nothing: '${spec}'`);
          }
        }
      }
    }

    // AST-based detection (immune to mentions inside comments/strings).
    const sf = ts.createSourceFile(f, text, ts.ScriptTarget.Latest, false);
    const sites = [];
    const visit = node => {
      if (ts.isCallExpression(node)) {
        if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
          const a = node.arguments[0];
          if (!a || !(ts.isStringLiteral(a) || ts.isNoSubstitutionTemplateLiteral(a))) {
            sites.push([node, 'non-literal dynamic import']);
          }
        } else if (
          ts.isIdentifier(node.expression) &&
          node.expression.text === 'fork' &&
          text.includes('child_process')
        ) {
          sites.push([node, 'child_process fork()']);
        }
      } else if (
        ts.isNewExpression(node) &&
        node.expression &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'Worker'
      ) {
        sites.push([node, 'new Worker(...)']);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);

    if (!hasAnnotation) {
      for (const [node, kind] of sites) {
        const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
        violations.push(`${rel}:${line + 1}: ${kind} without a // @dependency annotation in the file`);
      }
    }
  }

  if (violations.length) {
    for (const v of violations.sort()) console.error(v);
    console.error(`\n${violations.length} violation(s) in ${srcFiles.length} scanned files.`);
    process.exit(1);
  }
  console.error(`OK: ${srcFiles.length} files scanned, all dynamic-load sites annotated.`);
  process.exit(0);
}

if (checkMode) runCheck();

// ---------------------------------------------------------------------------
// --diff-excluded support: enumerate a package's source files (src/**/*.ts, tests excluded)
// once and cache it. Only invoked under the flag, so the normal flow pays nothing.
// ---------------------------------------------------------------------------

const pkgFilesCache = new Map();
function packageSourceFiles(pkgRel) {
  if (!pkgFilesCache.has(pkgRel)) {
    const out = [];
    const walk = dir => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name.endsWith('.ts') && !e.name.endsWith('.test.ts')) out.push(path.relative(repoRoot, p));
      }
    };
    const srcDir = path.join(repoRoot, pkgRel, 'src');
    if (existsSync(srcDir)) walk(srcDir);
    pkgFilesCache.set(pkgRel, out);
  }
  return pkgFilesCache.get(pkgRel);
}

// The yarn-project package a repo-relative file belongs to, or null.
function packageOf(rel) {
  const m = /^(yarn-project\/[^/]+)\/src\//.exec(rel);
  return m ? m[1] : null;
}

// ---------------------------------------------------------------------------
// Closure computation
// ---------------------------------------------------------------------------

// Group inputs by their governing tsconfig so each package gets one program.
const groups = new Map();
for (const file of files) {
  const entry = path.resolve(file);
  if (!existsSync(entry)) {
    console.error(`ERROR: no such file: ${entry}`);
    process.exitCode = 1;
    continue;
  }
  const cfgPath = ts.findConfigFile(path.dirname(entry), ts.sys.fileExists);
  if (!cfgPath) {
    console.error(`ERROR: no tsconfig.json found above ${entry}`);
    process.exitCode = 1;
    continue;
  }
  if (!groups.has(cfgPath)) groups.set(cfgPath, []);
  groups.get(cfgPath).push(entry);
}

for (const [cfgPath, entries] of groups) {
  const cfg = ts.parseJsonConfigFileContent(
    ts.readConfigFile(cfgPath, ts.sys.readFile).config,
    ts.sys,
    path.dirname(cfgPath),
  );

  // One file's outgoing edges in the program: the source files it pulls in, and the non-TS @dependency targets it adds
  // as leaves. @dependency targets that are TS files but not in the program are reported through `missingRoots` so the
  // caller can rebuild the program with them as extra roots.
  function edges(program, sf, missingRoots) {
    const sourceFiles = [];
    const leaves = [];
    // sf.imports is the compiler's collected specifier list: import/export-from clauses
    // and literal dynamic imports.
    for (const spec of sf.imports ?? []) {
      const mode = ts.getModeForUsageLocation(sf, spec, cfg.options);
      const resolved = program.getResolvedModule(sf, spec.text, mode)?.resolvedModule;
      if (resolved) sourceFiles.push(program.getSourceFile(resolved.resolvedFileName));
    }
    // /// <reference path="..."> is relative to the referencing file.
    for (const ref of sf.referencedFiles ?? []) {
      sourceFiles.push(program.getSourceFile(path.resolve(path.dirname(sf.fileName), ref.fileName)));
    }
    // /// <reference types="..."> — rare in repo files; resolve via the public API.
    for (const ref of sf.typeReferenceDirectives ?? []) {
      const resolved = ts.resolveTypeReferenceDirective(
        ref.fileName,
        sf.fileName,
        cfg.options,
        ts.sys,
      )?.resolvedTypeReferenceDirective;
      if (resolved?.resolvedFileName) sourceFiles.push(program.getSourceFile(resolved.resolvedFileName));
    }
    // node_modules and JSON files never carry @dependency annotations — skip the disk lookups entirely.
    if (sf.fileName.includes('/node_modules/') || sf.fileName.endsWith('.json')) return { sourceFiles, leaves };
    for (const target of annotationTargets(path.resolve(sf.fileName))) {
      if (/\.[cm]?tsx?$/.test(target)) {
        const tsf = program.getSourceFile(target);
        if (tsf) sourceFiles.push(tsf);
        else missingRoots.add(target);
      } else {
        leaves.push(target); // non-TS leaf (JSON config, binary, bundle)
      }
    }
    return { sourceFiles, leaves };
  }

  // BFS over the program's per-file edges, yielding one root's closure. `edgeCache` holds the edges of the current
  // program: most files are shared by many entries' closures.
  let edgeCache;
  function closure(program, rootPath, missingRoots) {
    const seen = new Set();
    const queue = [program.getSourceFile(rootPath)];
    while (queue.length) {
      const sf = queue.pop();
      if (!sf || seen.has(sf.fileName)) continue;
      seen.add(sf.fileName);
      if (!edgeCache.has(sf)) edgeCache.set(sf, edges(program, sf, missingRoots));
      const { sourceFiles, leaves } = edgeCache.get(sf);
      queue.push(...sourceFiles);
      for (const leaf of leaves) seen.add(leaf);
    }
    return seen;
  }

  // Stub host (see header): every /node_modules/ file and every JSON file parses as empty.
  // Stubs are cached so fixpoint rebuilds can reuse program structure.
  const host = ts.createCompilerHost(cfg.options);
  const realGetSourceFile = host.getSourceFile.bind(host);
  const stubs = new Map();
  host.getSourceFile = (fileName, languageVersion, ...rest) => {
    if (!fileName.includes('/node_modules/') && !fileName.endsWith('.json')) {
      return realGetSourceFile(fileName, languageVersion, ...rest);
    }
    if (!stubs.has(fileName)) stubs.set(fileName, ts.createSourceFile(fileName, '', languageVersion, false));
    return stubs.get(fileName);
  };

  // Module resolution (see header): the compiler's, with a resolved declaration replaced by the file it declares.
  const resolutionCache = ts.createModuleResolutionCache(
    host.getCurrentDirectory(),
    fileName => host.getCanonicalFileName(fileName),
    cfg.options,
  );
  host.getModuleResolutionCache = () => resolutionCache;
  host.resolveModuleNameLiterals = (literals, containingFile, redirectedReference, options, containingSourceFile) =>
    literals.map(literal => {
      const mode = ts.getModeForUsageLocation(containingSourceFile, literal, options);
      const result = ts.resolveModuleName(
        literal.text,
        containingFile,
        options,
        host,
        resolutionCache,
        redirectedReference,
        mode,
      );
      const resolved = result.resolvedModule;
      const declared = resolved && fileDeclaredBy(resolved.resolvedFileName);
      if (!declared) return result;
      const extension = declared.endsWith('.json') ? ts.Extension.Json : ts.Extension.Ts;
      return { ...result, resolvedModule: { ...resolved, resolvedFileName: declared, extension } };
    });

  // Fixpoint: annotation-discovered TS targets join the program as extra roots. Rebuilds
  // reuse the previous program, and in practice converge in zero or one extra iteration.
  let roots = [...entries];
  let program;
  let closures;
  for (;;) {
    program = ts.createProgram(roots, cfg.options, host, program);
    if (typeof program.getResolvedModule !== 'function') {
      console.error('ERROR: Program.getResolvedModule is gone — this TS version needs a script update.');
      process.exit(1);
    }
    const missingRoots = new Set();
    edgeCache = new Map();
    closures = new Map();
    for (const entry of entries) {
      closures.set(entry, program.getSourceFile(entry) ? closure(program, entry, missingRoots) : null);
    }
    const newRoots = [...missingRoots].filter(r => !roots.includes(r));
    if (newRoots.length === 0) break;
    roots = roots.concat(newRoots);
  }

  for (const entry of entries) {
    const entryClosure = closures.get(entry);
    if (!entryClosure) {
      console.error(`ERROR: ${entry} is not part of the program built from ${cfgPath}`);
      process.exitCode = 1;
      continue;
    }
    const repoFiles = new Set();
    let external = 0;
    for (const fileName of entryClosure) {
      const f = path.resolve(fileName);
      if (f.includes('/node_modules/')) {
        external++;
        if (all) repoFiles.add(path.relative(repoRoot, f));
        continue;
      }
      repoFiles.add(path.relative(repoRoot, f));
    }

    // Module resolution into a package is governed by its package.json (exports, main,
    // jest config), so every spanned package's manifest joins the closure. The base hash
    // (hash_deps_base) excludes per-package manifests in exchange: a manifest change then
    // only moves the keys of entries whose closure reaches that package.
    for (const pkg of new Set([...repoFiles].map(f => /^(yarn-project\/[^/]+)\//.exec(f)?.[1]).filter(Boolean))) {
      if (existsSync(path.join(repoRoot, pkg, 'package.json'))) repoFiles.add(`${pkg}/package.json`);
    }

    console.log(`# ${path.relative(repoRoot, entry)}`);
    if (diffExcluded) {
      const excluded = new Set();
      for (const pkg of new Set([...repoFiles].map(packageOf).filter(Boolean))) {
        for (const f of packageSourceFiles(pkg)) if (!repoFiles.has(f)) excluded.add(f);
      }
      for (const f of [...repoFiles, ...excluded].sort()) {
        console.log(`${repoFiles.has(f) ? '+' : '-'} ${f}`);
      }
      if (verbose) {
        console.error(
          `# ${path.relative(repoRoot, entry)}: ${repoFiles.size} included, ${excluded.size} excluded` +
            (all ? '' : `, ${external} node_modules files omitted (--all to include)`),
        );
      }
    } else {
      console.log([...repoFiles].sort().join('\n'));
      if (verbose) {
        console.error(
          `# ${path.relative(repoRoot, entry)}: ${repoFiles.size} files listed` +
            (all ? '' : `, ${external} node_modules files omitted (--all to include)`),
        );
      }
    }
  }
}
